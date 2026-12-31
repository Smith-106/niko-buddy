// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * atomic-read-tools.ts — Phase 2 五项零 LLM / 零写盘 / 零外网原子只读 MCP 工具门面。
 *
 * 严格依赖纪律：
 * 1. 所有 novel 域能力均经 `@/lib/novel` 顶层 barrel 导入（零深导入）；
 * 2. 严格零 LLM 调用、零磁盘写入、零出网请求（`searchWiki` 显式关闭 vector 与 rerank，
 *    `outline.read` 绝不调用 `searchWiki`）；
 * 3. 与 Rust 侧 `tools.rs` 1:1 对齐参数与返回契约：
 *    - `foreshadowing.list` (`foreshadowing-list`)
 *    - `character.read` (`character-read`)
 *    - `outline.read` (`outline-read`)
 *    - `style.exemplars` (`style-exemplars`)
 *    - `chapter.search` (`chapter-search`)
 */

import {
  analyzeForeshadowingDebt,
  auditResolvedForeshadowingQuality,
  getForeshadowingWatermark,
  loadForeshadowingTracker,
  type Foreshadowing,
  type ForeshadowingDebtItem,
  type ForeshadowingDebtReport,
  type ForeshadowingStatus,
  type ForeshadowingStore,
  type ResolvedForeshadowingQualityReport,
} from "@/lib/novel/memory"
import {
  ATOMIC_READ_MAX_CHAPTER,
  ATOMIC_READ_MAX_OFFSET,
  assertObjectParams,
  assertProjectPath,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  READ_ONLY_META,
  readOptionalBoolean,
  readOptionalIntInRange,
  readOptionalNonEmptyString,
} from "./atomic-read-tools-shared"

export {
  runCharacterRead,
  type CharacterReadAuraProjection,
  type CharacterReadDeps,
  type CharacterReadRecord,
  type CharacterReadResult,
  type CharacterReadStateProjection,
} from "./atomic-read-tools-character"
export {
  runOutlineRead,
  type OutlineChapterSummaryEntry,
  type OutlineReadDeps,
  type OutlineReadResult,
} from "./atomic-read-tools-outline"
export {
  runChapterSearch,
  runStyleExemplars,
  type ChapterSearchDeps,
  type ChapterSearchHit,
  type ChapterSearchResult,
  type ChapterSearchScope,
  type StyleExemplarReadItem,
  type StyleExemplarsDeps,
  type StyleExemplarsResult,
} from "./atomic-read-tools-search"

// ============================================================================
// 1. foreshadowing.list
// ============================================================================

const FORESHADOWING_LIST_KEYS = new Set([
  "status",
  "character",
  "currentChapter",
  "includeDebt",
  "includeResolvedQuality",
  "debtLevel",
  "offset",
  "limit",
])
const FORESHADOWING_STATUS_FILTERS = new Set([
  "all",
  "active",
  "planted",
  "advanced",
  "resolved",
  "abandoned",
  "overdue",
])
const DEBT_LEVELS = new Set(["critical", "warning", "normal"])

export type ForeshadowingListStatusFilter =
  | "all"
  | "active"
  | "planted"
  | "advanced"
  | "resolved"
  | "abandoned"
  | "overdue"

export interface ForeshadowingListDeps {
  loadTracker: (projectPath: string) => Promise<ForeshadowingStore>
}

export interface ForeshadowingListItem extends Foreshadowing {
  debtLevel: "critical" | "warning" | "normal" | null
  chaptersSincePlanted: number | null
  lastAdvancedChapter: number | null
  chaptersSinceAdvanced: number | null
}

export interface ForeshadowingListResult {
  projectPath: string
  currentChapter: number
  watermarkChapter: number
  lastUpdated: string
  total: number
  filteredTotal: number
  offset: number
  limit: number
  hasMore: boolean
  countsByStatus: Record<ForeshadowingStatus, number>
  items: ForeshadowingListItem[]
  debt?: ForeshadowingDebtReport
  resolvedQuality?: ResolvedForeshadowingQualityReport
  meta: typeof READ_ONLY_META
}

const DEBT_PRIORITY_ORDER: Record<"critical" | "warning" | "normal", number> = {
  critical: 0,
  warning: 1,
  normal: 2,
}

interface ParsedForeshadowingListParams {
  status: ForeshadowingListStatusFilter
  debtLevelFilter?: "critical" | "warning" | "normal"
  characterFilter?: string
  explicitCurrentChapter?: number
  includeDebtExplicit?: boolean
  includeResolvedQuality: boolean
  offset: number
  limit: number
}

function parseForeshadowingStatusParam(
  raw: unknown,
  toolName: string,
): ForeshadowingListStatusFilter {
  if (raw === undefined) return "all"
  if (typeof raw !== "string" || !FORESHADOWING_STATUS_FILTERS.has(raw)) {
    throw new Error(
      `${toolName} 的 status 非法：${String(raw)}（合法值：all, active, planted, advanced, resolved, abandoned, overdue）`,
    )
  }
  return raw as ForeshadowingListStatusFilter
}

function parseForeshadowingDebtLevelParam(
  raw: unknown,
  toolName: string,
): "critical" | "warning" | "normal" | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== "string" || !DEBT_LEVELS.has(raw)) {
    throw new Error(
      `${toolName} 的 debtLevel 非法：${String(raw)}（合法值：critical, warning, normal）`,
    )
  }
  return raw as "critical" | "warning" | "normal"
}

function parseForeshadowingListParams(
  params: Record<string, unknown>,
  toolName: string,
): ParsedForeshadowingListParams {
  return {
    status: parseForeshadowingStatusParam(params.status, toolName),
    debtLevelFilter: parseForeshadowingDebtLevelParam(params.debtLevel, toolName),
    characterFilter: readOptionalNonEmptyString(params, "character", toolName, 128),
    explicitCurrentChapter: readOptionalIntInRange(params, "currentChapter", 1, ATOMIC_READ_MAX_CHAPTER, toolName),
    includeDebtExplicit: readOptionalBoolean(params, "includeDebt", toolName),
    includeResolvedQuality: readOptionalBoolean(params, "includeResolvedQuality", toolName) === true,
    offset: readOptionalIntInRange(params, "offset", 0, ATOMIC_READ_MAX_OFFSET, toolName) ?? 0,
    limit: readOptionalIntInRange(params, "limit", 1, MAX_PAGE_LIMIT, toolName) ?? DEFAULT_PAGE_LIMIT,
  }
}

function countForeshadowingsByStatus(
  items: readonly Foreshadowing[],
): Record<ForeshadowingStatus, number> {
  const counts: Record<ForeshadowingStatus, number> = {
    planted: 0,
    advanced: 0,
    resolved: 0,
    abandoned: 0,
  }
  for (const item of items) {
    if (item.status in counts) {
      counts[item.status] += 1
    }
  }
  return counts
}

function matchesForeshadowingStatus(
  item: Foreshadowing,
  debtInfo: ForeshadowingDebtItem | undefined,
  status: ForeshadowingListStatusFilter,
): boolean {
  if (status === "all") return true
  if (status === "active") {
    return item.status === "planted" || item.status === "advanced"
  }
  if (status === "overdue") {
    if (item.status !== "planted" && item.status !== "advanced") return false
    return debtInfo?.debtLevel === "warning" || debtInfo?.debtLevel === "critical"
  }
  return item.status === status
}

function matchesForeshadowingCharacter(item: Foreshadowing, charNeedle?: string): boolean {
  if (!charNeedle) return true
  const related = Array.isArray(item.relatedCharacters) ? item.relatedCharacters : []
  if (related.some((name) => name.toLowerCase().includes(charNeedle))) return true
  if ((item.description ?? "").toLowerCase().includes(charNeedle)) return true
  return (item.name ?? "").toLowerCase().includes(charNeedle)
}

function matchesForeshadowingFilter(
  item: Foreshadowing,
  debtInfo: ForeshadowingDebtItem | undefined,
  status: ForeshadowingListStatusFilter,
  debtLevelFilter: "critical" | "warning" | "normal" | undefined,
  charNeedle?: string,
): boolean {
  if (!matchesForeshadowingStatus(item, debtInfo, status)) return false
  if (debtLevelFilter !== undefined && debtInfo?.debtLevel !== debtLevelFilter) return false
  return matchesForeshadowingCharacter(item, charNeedle)
}

function compareForeshadowingListItems(a: ForeshadowingListItem, b: ForeshadowingListItem): number {
  const rankA = a.debtLevel ? DEBT_PRIORITY_ORDER[a.debtLevel] : 3
  const rankB = b.debtLevel ? DEBT_PRIORITY_ORDER[b.debtLevel] : 3
  if (rankA !== rankB) return rankA - rankB
  if (a.plantedChapter !== b.plantedChapter) return a.plantedChapter - b.plantedChapter
  return a.id.localeCompare(b.id)
}

export async function runForeshadowingList(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<ForeshadowingListDeps>,
): Promise<ForeshadowingListResult> {
  const toolName = "foreshadowing.list"
  assertProjectPath(projectPath, toolName)
  assertObjectParams(params, FORESHADOWING_LIST_KEYS, toolName)
  const parsed = parseForeshadowingListParams(params, toolName)

  const loadTracker = depsOverrides?.loadTracker ?? loadForeshadowingTracker
  const store = await loadTracker(projectPath)
  const items = Array.isArray(store.items) ? store.items : []
  const lastUpdated = store.lastUpdated ?? ""
  const watermarkChapter = getForeshadowingWatermark(items)
  const currentChapter = parsed.explicitCurrentChapter ?? watermarkChapter

  const debtReport = analyzeForeshadowingDebt({ items, lastUpdated }, currentChapter)
  const debtById = new Map<string, ForeshadowingDebtItem>()
  for (const debtItem of debtReport.items) {
    debtById.set(debtItem.id, debtItem)
  }

  const countsByStatus = countForeshadowingsByStatus(items)
  const charNeedle = parsed.characterFilter?.toLowerCase()
  const filtered = items.filter((item) =>
    matchesForeshadowingFilter(
      item,
      debtById.get(item.id),
      parsed.status,
      parsed.debtLevelFilter,
      charNeedle,
    ),
  )

  const enriched: ForeshadowingListItem[] = filtered.map((item) => {
    const debtInfo = debtById.get(item.id)
    return {
      ...item,
      debtLevel: debtInfo?.debtLevel ?? null,
      chaptersSincePlanted: debtInfo?.chaptersSincePlanted ?? null,
      lastAdvancedChapter: debtInfo?.lastAdvancedChapter ?? null,
      chaptersSinceAdvanced: debtInfo?.chaptersSinceAdvanced ?? null,
    }
  })
  enriched.sort(compareForeshadowingListItems)

  const paged = enriched.slice(parsed.offset, parsed.offset + parsed.limit)
  const hasMore = parsed.offset + paged.length < enriched.length
  const includeDebt =
    parsed.includeDebtExplicit ?? (parsed.status === "overdue" || parsed.debtLevelFilter !== undefined)
  const resolvedQuality = parsed.includeResolvedQuality
    ? auditResolvedForeshadowingQuality({ items, lastUpdated })
    : undefined

  return {
    projectPath,
    currentChapter,
    watermarkChapter,
    lastUpdated,
    total: items.length,
    filteredTotal: enriched.length,
    offset: parsed.offset,
    limit: parsed.limit,
    hasMore,
    countsByStatus,
    items: paged,
    ...(includeDebt ? { debt: debtReport } : {}),
    ...(resolvedQuality ? { resolvedQuality } : {}),
    meta: READ_ONLY_META,
  }
}
