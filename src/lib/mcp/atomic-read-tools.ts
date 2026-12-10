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
  getForeshadowingWatermark,
  loadForeshadowingTracker,
  type Foreshadowing,
  type ForeshadowingDebtItem,
  type ForeshadowingDebtReport,
  type ForeshadowingStatus,
  type ForeshadowingStore,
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
  meta: typeof READ_ONLY_META
}

const DEBT_PRIORITY_ORDER: Record<"critical" | "warning" | "normal", number> = {
  critical: 0,
  warning: 1,
  normal: 2,
}

export async function runForeshadowingList(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<ForeshadowingListDeps>,
): Promise<ForeshadowingListResult> {
  const toolName = "foreshadowing.list"
  assertProjectPath(projectPath, toolName)
  assertObjectParams(params, FORESHADOWING_LIST_KEYS, toolName)

  let status: ForeshadowingListStatusFilter = "all"
  if (params.status !== undefined) {
    if (typeof params.status !== "string" || !FORESHADOWING_STATUS_FILTERS.has(params.status)) {
      throw new Error(
        `${toolName} 的 status 非法：${String(params.status)}（合法值：all, active, planted, advanced, resolved, abandoned, overdue）`,
      )
    }
    status = params.status as ForeshadowingListStatusFilter
  }

  let debtLevelFilter: "critical" | "warning" | "normal" | undefined
  if (params.debtLevel !== undefined) {
    if (typeof params.debtLevel !== "string" || !DEBT_LEVELS.has(params.debtLevel)) {
      throw new Error(
        `${toolName} 的 debtLevel 非法：${String(params.debtLevel)}（合法值：critical, warning, normal）`,
      )
    }
    debtLevelFilter = params.debtLevel as "critical" | "warning" | "normal"
  }

  const characterFilter = readOptionalNonEmptyString(params, "character", toolName, 128)
  const explicitCurrentChapter = readOptionalIntInRange(params, "currentChapter", 1, ATOMIC_READ_MAX_CHAPTER, toolName)
  const includeDebtExplicit = readOptionalBoolean(params, "includeDebt", toolName)
  const offset = readOptionalIntInRange(params, "offset", 0, ATOMIC_READ_MAX_OFFSET, toolName) ?? 0
  const limit = readOptionalIntInRange(params, "limit", 1, MAX_PAGE_LIMIT, toolName) ?? DEFAULT_PAGE_LIMIT

  const loadTracker = depsOverrides?.loadTracker ?? loadForeshadowingTracker
  const store = await loadTracker(projectPath)
  const items = Array.isArray(store.items) ? store.items : []
  const watermarkChapter = getForeshadowingWatermark(items)
  const currentChapter = explicitCurrentChapter ?? watermarkChapter

  const debtReport = analyzeForeshadowingDebt(
    { items, lastUpdated: store.lastUpdated ?? "" },
    currentChapter,
  )
  const debtById = new Map<string, ForeshadowingDebtItem>()
  for (const debtItem of debtReport.items) {
    debtById.set(debtItem.id, debtItem)
  }

  const countsByStatus: Record<ForeshadowingStatus, number> = {
    planted: 0,
    advanced: 0,
    resolved: 0,
    abandoned: 0,
  }
  for (const item of items) {
    if (item.status in countsByStatus) {
      countsByStatus[item.status] += 1
    }
  }

  const charNeedle = characterFilter?.toLowerCase()
  const filtered = items.filter((item) => {
    const debtInfo = debtById.get(item.id)
    if (status === "active") {
      if (item.status !== "planted" && item.status !== "advanced") return false
    } else if (status === "overdue") {
      if (item.status !== "planted" && item.status !== "advanced") return false
      if (!debtInfo || (debtInfo.debtLevel !== "warning" && debtInfo.debtLevel !== "critical")) {
        return false
      }
    } else if (status !== "all") {
      if (item.status !== status) return false
    }

    if (debtLevelFilter !== undefined) {
      if (!debtInfo || debtInfo.debtLevel !== debtLevelFilter) return false
    }

    if (charNeedle) {
      const related = Array.isArray(item.relatedCharacters) ? item.relatedCharacters : []
      const hitRelated = related.some((name) => name.toLowerCase().includes(charNeedle))
      const hitDesc = (item.description ?? "").toLowerCase().includes(charNeedle)
      const hitName = (item.name ?? "").toLowerCase().includes(charNeedle)
      if (!hitRelated && !hitDesc && !hitName) return false
    }
    return true
  })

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

  enriched.sort((a, b) => {
    const rankA = a.debtLevel ? DEBT_PRIORITY_ORDER[a.debtLevel] : 3
    const rankB = b.debtLevel ? DEBT_PRIORITY_ORDER[b.debtLevel] : 3
    if (rankA !== rankB) return rankA - rankB
    if (a.plantedChapter !== b.plantedChapter) return a.plantedChapter - b.plantedChapter
    return a.id.localeCompare(b.id)
  })

  const paged = enriched.slice(offset, offset + limit)
  const hasMore = offset + paged.length < enriched.length
  const includeDebt =
    includeDebtExplicit ?? (status === "overdue" || debtLevelFilter !== undefined)

  return {
    projectPath,
    currentChapter,
    watermarkChapter,
    lastUpdated: store.lastUpdated ?? "",
    total: items.length,
    filteredTotal: enriched.length,
    offset,
    limit,
    hasMore,
    countsByStatus,
    items: paged,
    ...(includeDebt ? { debt: debtReport } : {}),
    meta: READ_ONLY_META,
  }
}
