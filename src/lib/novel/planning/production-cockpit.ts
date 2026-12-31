// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * production-cockpit.ts — 商业连载产能与存稿水位驾驶舱 + 卷燃尽纯本地派生引擎（Issue #145.1）。
 *
 * 工程边界：
 * - 100% 纯函数、零网络请求、零文件 I/O、零静态耦合 `src/lib/novel/canon/**` 与 `outline-model.ts`；
 * - 仅从本地只读章节字数 / mtime / 状态、卷目标字数与 `.qm-drafts/` 只读元数据派生指标；
 * - 超龄草稿仅产出只读清单，绝不执行任何自动删除或写入操作。
 */

export const DEFAULT_DAILY_TARGET_WORDS = 4000
export const MIN_DAILY_TARGET_WORDS = 100
export const MAX_DAILY_TARGET_WORDS = 100_000
export const DEFAULT_STALE_DRAFT_DAYS = 14
export const PRODUCTION_WINDOW_OPTIONS = [7, 14, 30] as const

const DEFAULT_WARNING_RUNWAY_DAYS = 7
const DEFAULT_CRITICAL_RUNWAY_DAYS = 3
const MS_PER_DAY = 86_400_000
const ARCHIVED_OR_FINAL_DRAFT_STATUSES = new Set(["archived", "saved", "accepted", "deleted"])

export type ProductionWindowDays = (typeof PRODUCTION_WINDOW_OPTIONS)[number]
export type ProductionChapterStatus = "published" | "buffered" | "draft" | "planned"
export type RunwayAlertLevel = "healthy" | "warning" | "critical"

export interface ProductionChapterRecord {
  readonly chapterNumber: number
  readonly title?: string
  readonly volumeNumber?: number
  readonly words: number
  readonly mtimeMs?: number
  readonly updatedAt?: string
  /** 可选：章节初次创作/定稿时间（ISO 字符串），用于修旧章时避免把整章字数虚增到修改日。 */
  readonly createdAt?: string
  /** 可选：章节初次创作/定稿时间戳（毫秒，如文件 birthtimeMs）。 */
  readonly createdAtMs?: number
  /** 可选：本次或当日真实净增字数（若提供则仅将真实净增计入修改日）。 */
  readonly dailyDeltaWords?: number
  /** 可选：修改前的基线字数（若与 words 同传，则修改日增量 = max(0, words - baselineWords)）。 */
  readonly baselineWords?: number
  readonly status: ProductionChapterStatus
  readonly targetWords?: number
}

export interface ProductionVolumeTarget {
  readonly volumeNumber: number
  readonly title: string
  readonly targetWords: number
  readonly plannedChapters?: number
  readonly startChapter?: number
  readonly endChapter?: number
}

export interface DraftArtifactEntry {
  readonly id: string
  readonly filePath: string
  readonly fileName?: string
  readonly chapterNumber?: number
  readonly chapterName?: string
  readonly words?: number
  readonly mtimeMs?: number
  readonly updatedAt?: string
  readonly status?: string
}

export interface DailyOutputPoint {
  readonly dateKey: string
  readonly shortLabel: string
  readonly words: number
  readonly chapterCount: number
  readonly metTarget: boolean
}

export interface VolumeBurndownPoint {
  readonly stepIndex: number
  readonly chapterNumber: number | null
  readonly label: string
  readonly cumulativeWords: number
  readonly actualRemainingWords: number
  readonly idealRemainingWords: number
}

export interface VolumeBurndownSummary {
  readonly volumeNumber: number
  readonly title: string
  readonly targetWords: number
  readonly completedWords: number
  readonly draftWords: number
  readonly remainingWords: number
  readonly completionPercent: number
  readonly isOverTarget: boolean
  readonly completedChapters: number
  readonly plannedChapters: number
  readonly estimatedDaysRemaining: number
  readonly points: readonly VolumeBurndownPoint[]
}

export interface StaleDraftArtifact {
  readonly id: string
  readonly filePath: string
  readonly fileName: string
  readonly chapterNumber?: number
  readonly chapterName?: string
  readonly words: number
  readonly mtimeMs: number
  readonly ageDays: number
  readonly status: string
}

export interface BuildVolumeBurndownInput {
  readonly chapters: readonly ProductionChapterRecord[]
  readonly volumes?: readonly ProductionVolumeTarget[]
  readonly dailyTargetWords?: number
}

export interface FindStaleDraftsOptions {
  readonly staleThresholdDays?: number
  readonly nowMs?: number
}

export interface ComputeProductionCockpitInput {
  readonly chapters: readonly ProductionChapterRecord[]
  readonly volumes?: readonly ProductionVolumeTarget[]
  readonly drafts?: readonly DraftArtifactEntry[]
  /** 可选：按本地日期 YYYY-MM-DD 记录的真实日更净增字数真源（如来自手打净增账本），优先覆盖 mtime 推算。 */
  readonly dailyNetWordsByDate?: Readonly<Record<string, number>>
  /** 可选：覆盖时区偏移（分钟，与 Date.prototype.getTimezoneOffset 相反，例如东八区传 +480）；未传默认使用本地时区。 */
  readonly timeZoneOffsetMinutes?: number
  readonly dailyTargetWords?: number
  readonly windowDays?: ProductionWindowDays
  readonly warningThresholdDays?: number
  readonly criticalThresholdDays?: number
  readonly staleDraftDays?: number
  readonly nowMs?: number
}

export interface ProductionCockpitMetrics {
  readonly dailyTargetWords: number
  readonly windowDays: ProductionWindowDays
  readonly totalWords: number
  readonly publishedWords: number
  readonly bufferedWords: number
  readonly draftWords: number
  readonly publishedChapters: number
  readonly bufferedChapters: number
  readonly draftChapters: number
  readonly runwayDays: number
  readonly runwayAlertLevel: RunwayAlertLevel
  readonly warningThresholdDays: number
  readonly criticalThresholdDays: number
  readonly bufferGapWordsToHealthy: number
  readonly burnRateWordsPerDay: number
  readonly activeDayBurnRateWordsPerDay: number
  readonly burnRate7d: number
  readonly burnRate14d: number
  readonly burnRate30d: number
  readonly targetAttainmentRate: number
  readonly windowTotalWords: number
  readonly activeDaysCount: number
  readonly targetMetDaysCount: number
  readonly dailySeries: readonly DailyOutputPoint[]
  readonly dailySeriesByWindow: Readonly<Record<ProductionWindowDays, readonly DailyOutputPoint[]>>
  readonly volumeBurndown: readonly VolumeBurndownSummary[]
  readonly staleDrafts: readonly StaleDraftArtifact[]
}

function clampDailyTarget(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_DAILY_TARGET_WORDS
  const rounded = Math.round(raw)
  if (rounded < MIN_DAILY_TARGET_WORDS) return MIN_DAILY_TARGET_WORDS
  if (rounded > MAX_DAILY_TARGET_WORDS) return MAX_DAILY_TARGET_WORDS
  return rounded
}

function sanitizeWords(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0
  return Math.round(raw)
}

function normalizeWindowDays(raw: ProductionWindowDays | undefined): ProductionWindowDays {
  if (raw === 7 || raw === 14 || raw === 30) return raw
  return 14
}

function resolveTimestampMs(mtimeMs: number | undefined, updatedAt: string | undefined): number | null {
  if (typeof mtimeMs === "number" && Number.isFinite(mtimeMs) && mtimeMs > 0) {
    return mtimeMs
  }
  if (typeof updatedAt === "string" && updatedAt.trim().length > 0) {
    const parsed = Date.parse(updatedAt.trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

function formatDateKey(year: number, monthIndex0: number, dayOfMonth: number): string {
  const m = String(monthIndex0 + 1).padStart(2, "0")
  const d = String(dayOfMonth).padStart(2, "0")
  return `${year}-${m}-${d}`
}

/** 按本地时区（或显式传入的时区偏移分钟数，如东八区 +480）格式化自然日 YYYY-MM-DD。 */
function toLocalDateKey(epochMs: number, timeZoneOffsetMinutes?: number): string {
  if (typeof timeZoneOffsetMinutes === "number" && Number.isFinite(timeZoneOffsetMinutes)) {
    const shifted = new Date(epochMs + timeZoneOffsetMinutes * 60_000)
    return formatDateKey(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate())
  }
  const date = new Date(epochMs)
  return formatDateKey(date.getFullYear(), date.getMonth(), date.getDate())
}

/** 生成截至 nowMs 所在本地自然日的连续 windowDays 天日期键序列（DST 安全）。 */
function buildLocalWindowDateKeys(
  nowMs: number,
  windowDays: ProductionWindowDays,
  timeZoneOffsetMinutes?: number,
): string[] {
  const keys: string[] = []
  if (typeof timeZoneOffsetMinutes === "number" && Number.isFinite(timeZoneOffsetMinutes)) {
    const shifted = new Date(nowMs + timeZoneOffsetMinutes * 60_000)
    const baseYear = shifted.getUTCFullYear()
    const baseMonth = shifted.getUTCMonth()
    const baseDay = shifted.getUTCDate()
    for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
      const day = new Date(Date.UTC(baseYear, baseMonth, baseDay - offset))
      keys.push(formatDateKey(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()))
    }
    return keys
  }
  const nowDate = new Date(nowMs)
  const baseYear = nowDate.getFullYear()
  const baseMonth = nowDate.getMonth()
  const baseDay = nowDate.getDate()
  for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
    const day = new Date(baseYear, baseMonth, baseDay - offset)
    keys.push(formatDateKey(day.getFullYear(), day.getMonth(), day.getDate()))
  }
  return keys
}

function resolveExplicitDeltaWords(chapter: ProductionChapterRecord, totalWords: number): number | null {
  if (typeof chapter.dailyDeltaWords === "number" && Number.isFinite(chapter.dailyDeltaWords)) {
    return Math.max(0, Math.round(chapter.dailyDeltaWords))
  }
  if (typeof chapter.baselineWords === "number" && Number.isFinite(chapter.baselineWords)) {
    return Math.max(0, totalWords - sanitizeWords(chapter.baselineWords))
  }
  return null
}

/**
 * 识别“无创建时间戳/无净增字段，但因修订旧章导致 mtimeMs 日期严格晚于更高章号正式章”的倒挂记录，
 * 防止修旧章改几个错别字时把整章几千字虚增到修改当日峰值。
 */
function buildLaterFormalChapterEarliestDateKeyMap(
  chapters: readonly ProductionChapterRecord[],
  timeZoneOffsetMinutes?: number,
): Map<number, string> {
  const datedFormal: Array<{ chapterNumber: number; dateKey: string }> = []
  for (const ch of chapters) {
    if (ch.status !== "published" && ch.status !== "buffered") continue
    if (!Number.isFinite(ch.chapterNumber) || ch.chapterNumber <= 0) continue
    const effectiveTs =
      resolveTimestampMs(ch.createdAtMs, ch.createdAt) ?? resolveTimestampMs(ch.mtimeMs, ch.updatedAt)
    if (effectiveTs === null) continue
    datedFormal.push({
      chapterNumber: ch.chapterNumber,
      dateKey: toLocalDateKey(effectiveTs, timeZoneOffsetMinutes),
    })
  }
  datedFormal.sort((a, b) => b.chapterNumber - a.chapterNumber)

  const earliestAfterByChapter = new Map<number, string>()
  let runningEarliest: string | null = null
  let i = 0
  while (i < datedFormal.length) {
    const chNum = datedFormal[i]!.chapterNumber
    let groupMin = datedFormal[i]!.dateKey
    let j = i + 1
    while (j < datedFormal.length && datedFormal[j]!.chapterNumber === chNum) {
      if (datedFormal[j]!.dateKey < groupMin) groupMin = datedFormal[j]!.dateKey
      j += 1
    }
    if (runningEarliest !== null) {
      earliestAfterByChapter.set(chNum, runningEarliest)
    }
    if (runningEarliest === null || groupMin < runningEarliest) {
      runningEarliest = groupMin
    }
    i = j
  }
  return earliestAfterByChapter
}

function addBucketWords(
  buckets: Map<string, { words: number; chapterCount: number }>,
  dateKey: string,
  words: number,
  incrementChapterCount: boolean,
): void {
  if (words <= 0) return
  const bucket = buckets.get(dateKey)
  if (!bucket) return
  bucket.words += words
  if (incrementChapterCount) {
    bucket.chapterCount += 1
  }
}

function accumulateChapterIntoDailyBuckets(
  chapter: ProductionChapterRecord,
  buckets: Map<string, { words: number; chapterCount: number }>,
  laterFormalEarliestKey: ReadonlyMap<number, string>,
  tzOffset: number | undefined,
): void {
  if (chapter.status === "planned") return
  const words = sanitizeWords(chapter.words)
  if (words <= 0) return

  const modifiedTs = resolveTimestampMs(chapter.mtimeMs, chapter.updatedAt)
  const createdTs = resolveTimestampMs(chapter.createdAtMs, chapter.createdAt)
  const modifiedKey = modifiedTs !== null ? toLocalDateKey(modifiedTs, tzOffset) : null
  const createdKey = createdTs !== null ? toLocalDateKey(createdTs, tzOffset) : null
  const explicitDelta = resolveExplicitDeltaWords(chapter, words)

  if (explicitDelta !== null) {
    if (createdKey && modifiedKey && createdKey !== modifiedKey) {
      const createdWords = Math.max(0, words - explicitDelta)
      addBucketWords(buckets, createdKey, createdWords, true)
      addBucketWords(buckets, modifiedKey, explicitDelta, true)
    } else {
      const targetKey = modifiedKey ?? createdKey
      if (targetKey) {
        addBucketWords(buckets, targetKey, explicitDelta, true)
      }
    }
    return
  }

  if (createdKey) {
    // 有明确创建日期时，修旧章不再把整章字数搬运/虚增到修改当日，归属到创作当日。
    addBucketWords(buckets, createdKey, words, true)
    return
  }

  if (!modifiedKey) return

  // 无创建日期且无显式净增时，若修改日严格晚于更高章号正式章的最早日期，
  // 判定为“跨日修订旧章”，不将整章字数虚增到修改当日。
  const laterEarliest = laterFormalEarliestKey.get(chapter.chapterNumber)
  if (laterEarliest !== undefined && modifiedKey > laterEarliest) {
    return
  }

  addBucketWords(buckets, modifiedKey, words, true)
}

function applyDailyNetWordOverrides(
  orderedKeys: readonly string[],
  buckets: Map<string, { words: number; chapterCount: number }>,
  netOverrides: Readonly<Record<string, number>> | undefined,
): void {
  if (!netOverrides) return
  for (const dateKey of orderedKeys) {
    if (!Object.prototype.hasOwnProperty.call(netOverrides, dateKey)) continue
    const bucket = buckets.get(dateKey)
    if (bucket) {
      bucket.words = sanitizeWords(netOverrides[dateKey])
    }
  }
}

function buildDailyOutputSeries(
  chapters: readonly ProductionChapterRecord[],
  windowDays: ProductionWindowDays,
  dailyTargetWords: number,
  nowMs: number,
  options?: {
    readonly dailyNetWordsByDate?: Readonly<Record<string, number>>
    readonly timeZoneOffsetMinutes?: number
  },
): DailyOutputPoint[] {
  const tzOffset = options?.timeZoneOffsetMinutes
  const orderedKeys = buildLocalWindowDateKeys(nowMs, windowDays, tzOffset)
  const buckets = new Map<string, { words: number; chapterCount: number }>()
  for (const key of orderedKeys) {
    buckets.set(key, { words: 0, chapterCount: 0 })
  }

  const laterFormalEarliestKey = buildLaterFormalChapterEarliestDateKeyMap(chapters, tzOffset)
  for (const chapter of chapters) {
    accumulateChapterIntoDailyBuckets(chapter, buckets, laterFormalEarliestKey, tzOffset)
  }

  applyDailyNetWordOverrides(orderedKeys, buckets, options?.dailyNetWordsByDate)

  return orderedKeys.map((dateKey) => {
    const bucket = buckets.get(dateKey) ?? { words: 0, chapterCount: 0 }
    return {
      dateKey,
      shortLabel: dateKey.slice(5),
      words: bucket.words,
      chapterCount: bucket.chapterCount,
      metTarget: bucket.words >= dailyTargetWords,
    }
  })
}

function resolveAlertThresholds(
  warningInput: number | undefined,
  criticalInput: number | undefined,
): { warningThresholdDays: number; criticalThresholdDays: number } {
  const warning =
    typeof warningInput === "number" && Number.isFinite(warningInput) && warningInput > 0
      ? warningInput
      : DEFAULT_WARNING_RUNWAY_DAYS
  const rawCritical =
    typeof criticalInput === "number" && Number.isFinite(criticalInput) && criticalInput > 0
      ? criticalInput
      : DEFAULT_CRITICAL_RUNWAY_DAYS
  return {
    warningThresholdDays: warning,
    criticalThresholdDays: Math.min(rawCritical, warning),
  }
}

function classifyRunwayAlert(
  runwayDays: number,
  warningThresholdDays: number,
  criticalThresholdDays: number,
): RunwayAlertLevel {
  if (runwayDays < criticalThresholdDays) return "critical"
  if (runwayDays < warningThresholdDays) return "warning"
  return "healthy"
}

function resolveVolumeTargets(
  chapters: readonly ProductionChapterRecord[],
  volumes: readonly ProductionVolumeTarget[] | undefined,
): readonly ProductionVolumeTarget[] {
  if (volumes && volumes.length > 0) {
    return volumes.slice().sort((a, b) => a.volumeNumber - b.volumeNumber)
  }
  const discovered = new Map<number, { count: number; targetWords: number }>()
  for (const ch of chapters) {
    if (typeof ch.volumeNumber !== "number" || !Number.isInteger(ch.volumeNumber) || ch.volumeNumber <= 0) {
      continue
    }
    const existing = discovered.get(ch.volumeNumber) ?? { count: 0, targetWords: 0 }
    existing.count += 1
    existing.targetWords += sanitizeWords(ch.targetWords)
    discovered.set(ch.volumeNumber, existing)
  }
  return [...discovered.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([volumeNumber, info]) => ({
      volumeNumber,
      title: `Vol.${volumeNumber}`,
      targetWords: info.targetWords,
      plannedChapters: info.count,
    }))
}

function belongsToVolume(chapter: ProductionChapterRecord, volume: ProductionVolumeTarget): boolean {
  if (chapter.volumeNumber !== undefined) {
    return chapter.volumeNumber === volume.volumeNumber
  }
  if (volume.startChapter !== undefined && volume.endChapter !== undefined) {
    return chapter.chapterNumber >= volume.startChapter && chapter.chapterNumber <= volume.endChapter
  }
  return false
}

function buildSingleVolumeBurndown(
  volume: ProductionVolumeTarget,
  chapters: readonly ProductionChapterRecord[],
  dailyTargetWords: number,
): VolumeBurndownSummary {
  const matched = chapters
    .filter((ch) => belongsToVolume(ch, volume))
    .slice()
    .sort((a, b) => a.chapterNumber - b.chapterNumber)

  const targetWords = sanitizeWords(volume.targetWords)
  let completedWords = 0
  let draftWords = 0
  const completedList: ProductionChapterRecord[] = []

  for (const ch of matched) {
    const words = sanitizeWords(ch.words)
    if (ch.status === "published" || ch.status === "buffered") {
      completedWords += words
      completedList.push(ch)
    } else if (ch.status === "draft") {
      draftWords += words
    }
  }

  const plannedChapters = Math.max(volume.plannedChapters ?? 0, matched.length, completedList.length)
  const remainingWords = Math.max(0, targetWords - completedWords)
  const completionPercent =
    targetWords > 0
      ? Math.min(100, Number(((completedWords / targetWords) * 100).toFixed(1)))
      : completedWords > 0
        ? 100
        : 0

  const totalSteps = Math.max(1, plannedChapters)
  const points: VolumeBurndownPoint[] = [
    {
      stepIndex: 0,
      chapterNumber: null,
      label: "Start",
      cumulativeWords: 0,
      actualRemainingWords: targetWords,
      idealRemainingWords: targetWords,
    },
  ]

  let cumulative = 0
  completedList.forEach((ch, idx) => {
    const step = idx + 1
    cumulative += sanitizeWords(ch.words)
    const idealRemaining = Math.max(0, Math.round(targetWords * (1 - step / totalSteps)))
    points.push({
      stepIndex: step,
      chapterNumber: ch.chapterNumber,
      label: `Ch.${ch.chapterNumber}`,
      cumulativeWords: cumulative,
      actualRemainingWords: Math.max(0, targetWords - cumulative),
      idealRemainingWords: idealRemaining,
    })
  })

  return {
    volumeNumber: volume.volumeNumber,
    title: volume.title,
    targetWords,
    completedWords,
    draftWords,
    remainingWords,
    completionPercent,
    isOverTarget: targetWords > 0 && completedWords > targetWords,
    completedChapters: completedList.length,
    plannedChapters,
    estimatedDaysRemaining: remainingWords === 0 ? 0 : Math.ceil(remainingWords / dailyTargetWords),
    points,
  }
}

/** 派生各卷目标字数燃尽进度与逐章燃尽曲线坐标点。 */
export function buildVolumeBurndownSeries(input: BuildVolumeBurndownInput): VolumeBurndownSummary[] {
  const dailyTargetWords = clampDailyTarget(input.dailyTargetWords)
  const resolvedVolumes = resolveVolumeTargets(input.chapters, input.volumes)
  return resolvedVolumes.map((volume) =>
    buildSingleVolumeBurndown(volume, input.chapters, dailyTargetWords),
  )
}

function isQmDraftPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/").trim().toLowerCase()
  return norm.startsWith(".qm-drafts/") || norm.includes("/.qm-drafts/")
}

function extractFileName(filePath: string, explicit?: string): string {
  if (explicit && explicit.trim().length > 0) return explicit.trim()
  const norm = filePath.replace(/\\/g, "/")
  const parts = norm.split("/")
  return parts[parts.length - 1] ?? filePath
}

/** 只读识别 `.qm-drafts/` 下超过阈值天数的未归档草稿清单（绝不执行任何删除）。 */
export function findStaleDraftArtifacts(
  drafts: readonly DraftArtifactEntry[],
  options: FindStaleDraftsOptions = {},
): StaleDraftArtifact[] {
  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const thresholdDays =
    typeof options.staleThresholdDays === "number" &&
    Number.isFinite(options.staleThresholdDays) &&
    options.staleThresholdDays >= 1
      ? Math.floor(options.staleThresholdDays)
      : DEFAULT_STALE_DRAFT_DAYS

  const stale: StaleDraftArtifact[] = []
  for (const draft of drafts) {
    if (!draft.filePath || !isQmDraftPath(draft.filePath)) continue
    const normalizedStatus = (draft.status ?? "draft").trim().toLowerCase()
    if (ARCHIVED_OR_FINAL_DRAFT_STATUSES.has(normalizedStatus)) continue
    const mtimeMs = resolveTimestampMs(draft.mtimeMs, draft.updatedAt)
    if (mtimeMs === null) continue
    const ageDays = Math.floor((nowMs - mtimeMs) / MS_PER_DAY)
    if (ageDays < thresholdDays) continue
    stale.push({
      id: draft.id,
      filePath: draft.filePath,
      fileName: extractFileName(draft.filePath, draft.fileName),
      chapterNumber: draft.chapterNumber,
      chapterName: draft.chapterName,
      words: sanitizeWords(draft.words),
      mtimeMs,
      ageDays,
      status: normalizedStatus || "draft",
    })
  }

  return stale.sort((a, b) => b.ageDays - a.ageDays || a.filePath.localeCompare(b.filePath))
}

function summarizeSeriesBurnRate(series: readonly DailyOutputPoint[]): {
  totalWords: number
  burnRate: number
  activeDaysCount: number
  activeDayBurnRate: number
  targetMetDaysCount: number
} {
  let totalWords = 0
  let activeDaysCount = 0
  let targetMetDaysCount = 0
  for (const point of series) {
    totalWords += point.words
    if (point.words > 0) activeDaysCount += 1
    if (point.metTarget) targetMetDaysCount += 1
  }
  const days = Math.max(1, series.length)
  return {
    totalWords,
    burnRate: Math.round(totalWords / days),
    activeDaysCount,
    activeDayBurnRate: activeDaysCount > 0 ? Math.round(totalWords / activeDaysCount) : 0,
    targetMetDaysCount,
  }
}

/** 聚合派生连载产能、存稿水位、7/14/30 天日更序列、各卷燃尽进度与超龄草稿清单。 */
export function computeProductionCockpitMetrics(
  input: ComputeProductionCockpitInput,
): ProductionCockpitMetrics {
  const dailyTargetWords = clampDailyTarget(input.dailyTargetWords)
  const windowDays = normalizeWindowDays(input.windowDays)
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
  const { warningThresholdDays, criticalThresholdDays } = resolveAlertThresholds(
    input.warningThresholdDays,
    input.criticalThresholdDays,
  )

  let publishedWords = 0
  let bufferedWords = 0
  let draftWords = 0
  let publishedChapters = 0
  let bufferedChapters = 0
  let draftChapters = 0

  for (const ch of input.chapters) {
    const words = sanitizeWords(ch.words)
    if (ch.status === "published") {
      publishedWords += words
      publishedChapters += 1
    } else if (ch.status === "buffered") {
      bufferedWords += words
      bufferedChapters += 1
    } else if (ch.status === "draft") {
      draftWords += words
      draftChapters += 1
    }
  }

  const totalWords = publishedWords + bufferedWords + draftWords
  const runwayDays = Number((bufferedWords / dailyTargetWords).toFixed(1))
  const runwayAlertLevel = classifyRunwayAlert(
    runwayDays,
    warningThresholdDays,
    criticalThresholdDays,
  )
  const healthyTargetWords = Math.round(warningThresholdDays * dailyTargetWords)
  const bufferGapWordsToHealthy = Math.max(0, healthyTargetWords - bufferedWords)

  const seriesOptions = {
    dailyNetWordsByDate: input.dailyNetWordsByDate,
    timeZoneOffsetMinutes: input.timeZoneOffsetMinutes,
  }
  const series7 = buildDailyOutputSeries(input.chapters, 7, dailyTargetWords, nowMs, seriesOptions)
  const series14 = buildDailyOutputSeries(input.chapters, 14, dailyTargetWords, nowMs, seriesOptions)
  const series30 = buildDailyOutputSeries(input.chapters, 30, dailyTargetWords, nowMs, seriesOptions)
  const dailySeriesByWindow: Record<ProductionWindowDays, readonly DailyOutputPoint[]> = {
    7: series7,
    14: series14,
    30: series30,
  }
  const activeSeries = dailySeriesByWindow[windowDays]
  const activeSummary = summarizeSeriesBurnRate(activeSeries)
  const summary7 = summarizeSeriesBurnRate(series7)
  const summary14 = summarizeSeriesBurnRate(series14)
  const summary30 = summarizeSeriesBurnRate(series30)

  const targetAttainmentRate = Number((activeSummary.burnRate / dailyTargetWords).toFixed(3))
  const volumeBurndown = buildVolumeBurndownSeries({
    chapters: input.chapters,
    volumes: input.volumes,
    dailyTargetWords,
  })
  const staleDrafts = findStaleDraftArtifacts(input.drafts ?? [], {
    staleThresholdDays: input.staleDraftDays,
    nowMs,
  })

  return {
    dailyTargetWords,
    windowDays,
    totalWords,
    publishedWords,
    bufferedWords,
    draftWords,
    publishedChapters,
    bufferedChapters,
    draftChapters,
    runwayDays,
    runwayAlertLevel,
    warningThresholdDays,
    criticalThresholdDays,
    bufferGapWordsToHealthy,
    burnRateWordsPerDay: activeSummary.burnRate,
    activeDayBurnRateWordsPerDay: activeSummary.activeDayBurnRate,
    burnRate7d: summary7.burnRate,
    burnRate14d: summary14.burnRate,
    burnRate30d: summary30.burnRate,
    targetAttainmentRate,
    windowTotalWords: activeSummary.totalWords,
    activeDaysCount: activeSummary.activeDaysCount,
    targetMetDaysCount: activeSummary.targetMetDaysCount,
    dailySeries: activeSeries,
    dailySeriesByWindow,
    volumeBurndown,
    staleDrafts,
  }
}
