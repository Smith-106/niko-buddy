import type { Foreshadowing, ForeshadowingStore } from "./foreshadowing-tracker"

export type ForeshadowingActiveDebtLevel = "critical" | "warning" | "normal"
export type ForeshadowingDebtLevel = ForeshadowingActiveDebtLevel | "resolved" | "abandoned"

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
}

export interface ForeshadowingItemDebtClassification {
  debtLevel: ForeshadowingDebtLevel
  lastAdvancedChapter?: number
  chaptersSincePlanted: number
  chaptersSinceAdvanced?: number
  staleChapters: number
}

export interface ForeshadowingDebtReport {
  items: ForeshadowingDebtItem[]
  totalUnresolved: number
  criticalCount: number
  warningCount: number
  debtScore: number
  thresholds: { plantedStale: number; advancedStale: number; densityLimit: number }
}

export interface ForeshadowingDebtOptions {
  plantedStale?: number
  advancedStale?: number
  densityLimit?: number
}

export const DEFAULT_PLANTED_STALE = 5
export const DEFAULT_ADVANCED_STALE = 10
export const DEFAULT_DENSITY_LIMIT = 5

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
 * - `planted` 距埋设章 `>= plantedStale` → `critical`
 * - `advanced` 存在有效推进章且距最近推进章 `>= advancedStale` → `warning`
 * - `resolved` / `abandoned` 已退出活跃伏笔链，`staleChapters = 0`
 */
export function classifyForeshadowingDebtItem(
  item: Foreshadowing,
  currentChapter: number,
  options?: ForeshadowingDebtOptions,
): ForeshadowingItemDebtClassification {
  const plantedStale = options?.plantedStale ?? DEFAULT_PLANTED_STALE
  const advancedStale = options?.advancedStale ?? DEFAULT_ADVANCED_STALE
  const chaptersSincePlanted = currentChapter - item.plantedChapter
  const validAdvanced = extractValidAdvancedChapters(item.advancedChapters)
  const lastAdvancedChapter = validAdvanced.length > 0 ? Math.max(...validAdvanced) : undefined
  const chaptersSinceAdvanced =
    lastAdvancedChapter !== undefined ? currentChapter - lastAdvancedChapter : undefined

  if (item.status === "resolved") {
    return {
      debtLevel: "resolved",
      lastAdvancedChapter,
      chaptersSincePlanted,
      chaptersSinceAdvanced,
      staleChapters: 0,
    }
  }
  if (item.status === "abandoned") {
    return {
      debtLevel: "abandoned",
      lastAdvancedChapter,
      chaptersSincePlanted,
      chaptersSinceAdvanced,
      staleChapters: 0,
    }
  }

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

  return {
    debtLevel,
    lastAdvancedChapter,
    chaptersSincePlanted,
    chaptersSinceAdvanced,
    staleChapters,
  }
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

    return {
      id: item.id,
      name: item.name,
      description: item.description,
      status: item.status,
      plantedChapter: item.plantedChapter,
      lastAdvancedChapter: classified.lastAdvancedChapter,
      chaptersSincePlanted: classified.chaptersSincePlanted,
      chaptersSinceAdvanced: classified.chaptersSinceAdvanced,
      debtLevel,
    }
  })

  const criticalCount = items.filter((item) => item.debtLevel === "critical").length
  const warningCount = items.filter((item) => item.debtLevel === "warning").length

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
    debtScore,
    thresholds: { plantedStale, advancedStale, densityLimit },
  }
}
