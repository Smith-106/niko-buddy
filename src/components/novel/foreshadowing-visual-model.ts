// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 伏笔可视化数据引擎（纯函数、零副作用）：
 * - 计算每条伏笔的章节里程碑链（埋设 ○ → 历次推进 ● → 回收 ✓ / 废弃 × / 悬置预警 ⚠）
 * - 生成自适应章节窗口预设（全书 / 分卷区间 / 最近 30 章）与多维度筛选
 * - 支持三种确定性剧情树聚类口径：按核心人物 / 按起埋卷段 / 按事件与主题脉络
 * - 生成 `@xyflow/react` 水平思维导图式剧情树节点与边布局（支持按枝干折叠/展开与选中展开里程碑）
 */

import type { Edge, Node } from "@xyflow/react"
import {
  analyzeForeshadowingDebt,
  resolveForeshadowingWatermark as resolveRawForeshadowingWatermark,
  type Foreshadowing,
  type ForeshadowingDebtItem,
  type ForeshadowingDebtLevel,
  type ForeshadowingDebtReport,
  type ForeshadowingStatus,
} from "@/lib/novel/memory"
import { FORESHADOWING_MAX_CHAPTER } from "./foreshadowing-helpers"

export const MAX_VOLUME_PRESETS = 200
export const MAX_LEAVES_PER_BRANCH_CANVAS = 18

/** 计算并钳制伏笔章节水位到 [1, FORESHADOWING_MAX_CHAPTER]，阻断异常大章号引发 OOM。 */
export function resolveForeshadowingWatermark(
  items: readonly Foreshadowing[] | null | undefined,
  anchor?: number | null,
): number {
  const raw = resolveRawForeshadowingWatermark(items, anchor)
  if (!Number.isFinite(raw) || raw < 1) return 1
  return Math.min(Math.floor(raw), FORESHADOWING_MAX_CHAPTER)
}

export type { ForeshadowingDebtLevel }
export type ForeshadowingVisualStatusFilter = "all" | "open" | "critical" | "warning" | "resolved" | "abandoned"
export type ForeshadowingChainSort = "urgency" | "planted" | "recent"
export type ForeshadowingTreeGroupBy = "character" | "volume" | "theme"

export type MilestoneKind = "planted" | "advanced" | "resolved" | "abandoned" | "overdue"

export interface ForeshadowingMilestone {
  readonly kind: MilestoneKind
  readonly chapter: number
  readonly staleSpan?: number
}

export interface ForeshadowingChainRow {
  readonly item: Foreshadowing
  readonly debtLevel: ForeshadowingDebtLevel
  readonly milestones: readonly ForeshadowingMilestone[]
  readonly startChapter: number
  readonly endChapter: number
  readonly lastActiveChapter: number
  readonly span: number
  readonly staleChapters: number
  readonly inferredCharacters: readonly string[]
  readonly inferredThemes: readonly string[]
}

export interface ChapterWindowPreset {
  readonly id: string
  readonly start: number
  readonly end: number
  readonly kind: "all" | "volume" | "recent"
  readonly volumeIndex?: number
}

export interface ForeshadowingChainIndex {
  readonly allRows: readonly ForeshadowingChainRow[]
  readonly minChapter: number
  readonly maxChapter: number
  readonly watermark: number
  readonly debtReport: ForeshadowingDebtReport
  readonly presets: readonly ChapterWindowPreset[]
  readonly availableCharacters: readonly string[]
  readonly counts: {
    readonly total: number
    readonly open: number
    readonly critical: number
    readonly warning: number
    readonly resolved: number
    readonly abandoned: number
  }
}

export interface ForeshadowingChainModel extends ForeshadowingChainIndex {
  readonly rows: readonly ForeshadowingChainRow[]
  readonly viewStartChapter: number
  readonly viewEndChapter: number
}

export interface ForeshadowingTreeBranch {
  readonly id: string
  readonly label: string
  readonly kind: ForeshadowingTreeGroupBy
  readonly isFallback: boolean
  readonly rows: readonly ForeshadowingChainRow[]
  readonly openCount: number
  readonly criticalCount: number
  readonly warningCount: number
  readonly resolvedCount: number
  readonly minChapter: number
  readonly maxChapter: number
}

export interface ForeshadowingTreeModel {
  readonly groupBy: ForeshadowingTreeGroupBy
  readonly branches: readonly ForeshadowingTreeBranch[]
  readonly totalRows: number
  readonly defaultExpandedIds: readonly string[]
}

export interface RootTreeNodeData extends Record<string, unknown> {
  readonly title: string
  readonly total: number
  readonly open: number
  readonly resolved: number
  readonly critical: number
}

export interface BranchTreeNodeData extends Record<string, unknown> {
  readonly branchId: string
  readonly label: string
  readonly count: number
  readonly openCount: number
  readonly criticalCount: number
  readonly resolvedCount: number
  readonly expanded: boolean
  readonly isFallback: boolean
  readonly chapterRange: string
  readonly hiddenCount: number
}

export interface OverflowTreeNodeData extends Record<string, unknown> {
  readonly branchId: string
  readonly hiddenCount: number
  readonly visibleCount: number
  readonly totalCount: number
}

export interface LeafTreeNodeData extends Record<string, unknown> {
  readonly itemId: string
  readonly name: string
  readonly status: ForeshadowingStatus
  readonly debtLevel: ForeshadowingDebtLevel
  readonly plantedChapter: number
  readonly advanceCount: number
  readonly endChapter: number
  readonly staleChapters: number
  readonly selected: boolean
}

export interface MilestoneTreeNodeData extends Record<string, unknown> {
  readonly itemId: string
  readonly kind: MilestoneKind
  readonly chapter: number
  readonly staleSpan?: number
}

export type ForeshadowingTreeFlowNode =
  | Node<RootTreeNodeData, "rootNode">
  | Node<BranchTreeNodeData, "branchNode">
  | Node<LeafTreeNodeData, "leafNode">
  | Node<OverflowTreeNodeData, "overflowNode">
  | Node<MilestoneTreeNodeData, "milestoneNode">

export interface ForeshadowingFlowLeafMeta {
  readonly nodeIndex: number
  readonly leafId: string
  readonly leafY: number
  readonly row: ForeshadowingChainRow
}

export interface ForeshadowingFlowBaseGraph {
  readonly nodes: readonly ForeshadowingTreeFlowNode[]
  readonly edges: readonly Edge[]
  readonly leafMetaByItemId: ReadonlyMap<string, ForeshadowingFlowLeafMeta>
  readonly layoutScale?: number
}

export interface ForeshadowingFlowGraph {
  readonly nodes: ForeshadowingTreeFlowNode[]
  readonly edges: Edge[]
}

export interface ForeshadowingFlowSelectionResult extends ForeshadowingFlowGraph {
  readonly milestoneEdges: readonly Edge[]
  readonly milestoneCount: number
}

const DEFAULT_THEME_STOP_WORDS = new Set([
  "unknown", "secret", "clue", "issue", "plan", "system", "center", "record", "status", "chapter",
])

function buildStopWordSet(extraStopWords?: readonly string[]): ReadonlySet<string> {
  if (!extraStopWords || extraStopWords.length === 0) return DEFAULT_THEME_STOP_WORDS
  const merged = new Set(DEFAULT_THEME_STOP_WORDS)
  for (const word of extraStopWords) {
    const trimmed = word.trim().toLowerCase()
    if (trimmed.length > 0) merged.add(trimmed)
  }
  return merged
}

function safeList<T>(value: readonly T[] | undefined | null): readonly T[] {
  return Array.isArray(value) ? value : []
}

function normalizePositiveChapter(n: unknown, fallback = 1): number {
  const num = typeof n === "number" ? Math.floor(n) : Number.NaN
  if (!Number.isFinite(num) || num < 1) {
    const safeFallback = Number.isFinite(fallback) && fallback >= 1 ? Math.floor(fallback) : 1
    return Math.min(safeFallback, FORESHADOWING_MAX_CHAPTER)
  }
  return Math.min(num, FORESHADOWING_MAX_CHAPTER)
}

function dedupeSortedChapters(chapters: readonly number[]): number[] {
  const set = new Set<number>()
  for (const ch of chapters) {
    if (typeof ch === "number" && Number.isFinite(ch) && ch >= 1) {
      set.add(Math.min(Math.floor(ch), FORESHADOWING_MAX_CHAPTER))
    }
  }
  return Array.from(set).sort((a, b) => a - b)
}

function clampItemForDebt(item: Foreshadowing): Foreshadowing {
  const plantedChapter = normalizePositiveChapter(item.plantedChapter, 1)
  const advancedChapters = dedupeSortedChapters(safeList(item.advancedChapters))
  const resolvedChapter =
    item.resolvedChapter !== undefined
      ? normalizePositiveChapter(item.resolvedChapter, plantedChapter)
      : undefined
  return {
    ...item,
    plantedChapter,
    advancedChapters,
    ...(resolvedChapter !== undefined ? { resolvedChapter } : {}),
  }
}

function inferEntityMatches(item: Foreshadowing, sortedKnownEntities: readonly string[]): string[] {
  const explicit = safeList(item.relatedCharacters)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (explicit.length > 0) return Array.from(new Set(explicit))
  if (sortedKnownEntities.length === 0) return []
  const haystack = `${item.name} ${item.description ?? ""}`
  const matched: string[] = []
  for (const entity of sortedKnownEntities) {
    if (haystack.includes(entity)) {
      matched.push(entity)
      if (matched.length >= 3) break
    }
  }
  return matched
}

/** 提取单条伏笔中的候选主题词块（中英文实词，供频率聚类）。 */
function extractCandidateTerms(item: Foreshadowing, stopWords: ReadonlySet<string>): string[] {
  const explicit = safeList(item.relatedEvents)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
  if (explicit.length > 0) return Array.from(new Set(explicit))

  const text = item.name.replace(/第\s*\d+\s*章/g, " ")
  const found = new Set<string>()
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,8}/g) ?? []
  for (const run of cjkRuns) {
    if (run.length <= 4 && !stopWords.has(run)) {
      found.add(run)
    }
    const maxLen = Math.min(4, run.length)
    for (let len = 2; len <= maxLen; len += 1) {
      for (let i = 0; i <= run.length - len; i += 1) {
        const sub = run.slice(i, i + len)
        if (!stopWords.has(sub)) found.add(sub)
      }
    }
  }
  const latinRuns = text.match(/[A-Za-z][A-Za-z0-9_-]{1,14}/g) ?? []
  for (const token of latinRuns) {
    if (!stopWords.has(token.toLowerCase())) found.add(token)
  }
  return Array.from(found)
}

function buildThemeAssignment(
  items: readonly Foreshadowing[],
  stopWords: ReadonlySet<string>,
): Map<string, string[]> {
  const perItemTerms = new Map<string, string[]>()
  const termFreq = new Map<string, number>()

  for (const item of items) {
    const terms = extractCandidateTerms(item, stopWords)
    perItemTerms.set(item.id, terms)
    for (const term of terms) {
      termFreq.set(term, (termFreq.get(term) ?? 0) + 1)
    }
  }

  const assigned = new Map<string, string[]>()
  for (const item of items) {
    const explicit = safeList(item.relatedEvents)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2)
    if (explicit.length > 0) {
      assigned.set(item.id, Array.from(new Set(explicit)))
      continue
    }
    const terms = perItemTerms.get(item.id) ?? []
    const recurring = terms.filter((term) => (termFreq.get(term) ?? 0) >= 2)
    if (recurring.length === 0) {
      assigned.set(item.id, [])
      continue
    }
    recurring.sort((a, b) => {
      const scoreA = (termFreq.get(a) ?? 0) * (1 + Math.min(a.length, 4) * 0.35)
      const scoreB = (termFreq.get(b) ?? 0) * (1 + Math.min(b.length, 4) * 0.35)
      return scoreB - scoreA || b.length - a.length || a.localeCompare(b)
    })
    assigned.set(item.id, [recurring[0]])
  }
  return assigned
}

function buildSingleChainRow(
  item: Foreshadowing,
  watermark: number,
  debtItem: ForeshadowingDebtItem | undefined,
  sortedEntities: readonly string[],
  themes: readonly string[],
): ForeshadowingChainRow {
  const planted = normalizePositiveChapter(item.plantedChapter, 1)
  const rawAdvanced = dedupeSortedChapters(safeList(item.advancedChapters)).filter((ch) => ch >= planted)
  const resolved =
    item.status === "resolved"
      ? normalizePositiveChapter(item.resolvedChapter ?? rawAdvanced[rawAdvanced.length - 1] ?? planted, planted)
      : undefined
  const filteredAdvanced = resolved !== undefined ? rawAdvanced.filter((ch) => ch < resolved) : rawAdvanced
  const lastAdvanced = filteredAdvanced.length > 0 ? filteredAdvanced[filteredAdvanced.length - 1] : undefined
  const debtLevel: ForeshadowingDebtLevel =
    item.status === "resolved"
      ? "resolved"
      : item.status === "abandoned"
        ? "abandoned"
        : debtItem?.debtLevel ?? "normal"
  const staleChapters =
    item.status === "resolved" || item.status === "abandoned"
      ? 0
      : item.status === "planted"
        ? Math.max(0, debtItem?.chaptersSincePlanted ?? watermark - planted)
        : Math.max(
            0,
            debtItem?.chaptersSinceAdvanced ??
              (lastAdvanced !== undefined ? watermark - lastAdvanced : watermark - planted),
          )

  const milestones: ForeshadowingMilestone[] = [{ kind: "planted", chapter: planted }]
  for (const ch of filteredAdvanced) {
    milestones.push({ kind: "advanced", chapter: ch })
  }
  if (item.status === "resolved" && resolved !== undefined) {
    milestones.push({ kind: "resolved", chapter: Math.max(planted, resolved) })
  } else if (item.status === "abandoned") {
    milestones.push({ kind: "abandoned", chapter: lastAdvanced ?? planted })
  } else if (debtLevel === "critical" || debtLevel === "warning") {
    milestones.push({ kind: "overdue", chapter: Math.max(planted, watermark), staleSpan: staleChapters })
  }

  const lastActiveChapter = resolved ?? lastAdvanced ?? planted
  const endChapter =
    item.status === "resolved"
      ? Math.max(planted, resolved ?? planted)
      : item.status === "abandoned"
        ? lastActiveChapter
        : Math.max(planted, watermark)

  return {
    item,
    debtLevel,
    milestones,
    startChapter: planted,
    endChapter,
    lastActiveChapter,
    span: Math.max(0, endChapter - planted),
    staleChapters,
    inferredCharacters: inferEntityMatches(item, sortedEntities),
    inferredThemes: themes,
  }
}

/** 按全书跨度生成自适应章节滑窗预设（全书 + 分卷区间 + 最近 30 章），O(1) 硬上限防大章号卡死。 */
export function buildChapterWindowPresets(minChapter: number, maxChapter: number): ChapterWindowPreset[] {
  const safeMin = normalizePositiveChapter(minChapter, 1)
  const safeMax = Math.max(safeMin, normalizePositiveChapter(maxChapter, safeMin))
  const presets: ChapterWindowPreset[] = [{ id: "all", start: safeMin, end: safeMax, kind: "all" }]
  const totalSpan = safeMax - safeMin + 1
  if (totalSpan <= 40) return presets

  const baseStep = totalSpan > 240 ? 60 : totalSpan > 120 ? 50 : 30
  const step = Math.max(baseStep, Math.ceil(safeMax / MAX_VOLUME_PRESETS))
  let volumeIdx = 1
  for (let start = 1; start <= safeMax; start += step) {
    const end = Math.min(safeMax, start + step - 1)
    presets.push({ id: `vol-${start}-${end}`, start, end, kind: "volume", volumeIndex: volumeIdx })
    volumeIdx += 1
  }
  if (safeMax > 30) {
    presets.push({ id: "recent-30", start: Math.max(1, safeMax - 29), end: safeMax, kind: "recent" })
  }
  return presets
}

function rowIntersectsWindow(row: ForeshadowingChainRow, start: number, end: number): boolean {
  if (row.startChapter >= start && row.startChapter <= end) return true
  if (row.milestones.some((m) => m.chapter >= start && m.chapter <= end && m.kind !== "overdue")) return true
  return row.startChapter <= end && row.endChapter >= start && row.item.status !== "abandoned"
}

function matchesStatusFilter(row: ForeshadowingChainRow, filter: ForeshadowingVisualStatusFilter): boolean {
  if (filter === "all") return true
  if (filter === "open") return row.item.status === "planted" || row.item.status === "advanced"
  if (filter === "critical") return row.debtLevel === "critical"
  if (filter === "warning") return row.debtLevel === "warning"
  if (filter === "resolved") return row.item.status === "resolved"
  return row.item.status === "abandoned"
}

function matchesSearch(row: ForeshadowingChainRow, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const hay = [
    row.item.name,
    row.item.description,
    row.item.notes,
    ...row.inferredCharacters,
    ...row.inferredThemes,
    ...safeList(row.item.relatedEvents),
  ]
    .join(" ")
    .toLowerCase()
  return hay.includes(q)
}

function urgencyRank(level: ForeshadowingDebtLevel): number {
  switch (level) {
    case "critical": return 0
    case "warning": return 1
    case "normal": return 2
    case "resolved": return 3
    case "abandoned": return 4
  }
}

function sortChainRows(rows: ForeshadowingChainRow[], sortBy: ForeshadowingChainSort): ForeshadowingChainRow[] {
  return [...rows].sort((a, b) => {
    if (sortBy === "planted") {
      return a.startChapter - b.startChapter || urgencyRank(a.debtLevel) - urgencyRank(b.debtLevel)
    }
    if (sortBy === "recent") {
      return b.lastActiveChapter - a.lastActiveChapter || urgencyRank(a.debtLevel) - urgencyRank(b.debtLevel)
    }
    return (
      urgencyRank(a.debtLevel) - urgencyRank(b.debtLevel) ||
      b.staleChapters - a.staleChapters ||
      a.startChapter - b.startChapter
    )
  })
}

/** 阶段 1：构造全量索引（债务分析 + 实体关联 + n-gram 主题聚簇 + 分卷预设），仅依赖底层数据集合。 */
export function buildForeshadowingChainIndex(params: {
  readonly items: readonly Foreshadowing[]
  readonly anchor?: number | null
  readonly knownEntities?: readonly string[]
  readonly themeStopWords?: readonly string[]
}): ForeshadowingChainIndex {
  const { items, anchor = null, knownEntities = [], themeStopWords } = params

  const watermark = resolveForeshadowingWatermark(items, anchor)
  const clampedForDebt = items.map(clampItemForDebt)
  const debtReport = analyzeForeshadowingDebt({ items: clampedForDebt, lastUpdated: "" }, watermark)
  const sortedEntities = Array.from(
    new Set(knownEntities.map((e) => e.trim()).filter((e) => e.length >= 2)),
  ).sort((a, b) => b.length - a.length)
  const stopWords = buildStopWordSet(themeStopWords)
  const themeMap = buildThemeAssignment(items, stopWords)

  const debtById = new Map(debtReport.items.map((item) => [item.id, item]))
  let debtCursor = 0
  const allRows = items.map((item) => {
    const isActive = item.status === "planted" || item.status === "advanced"
    const indexedDebt = isActive ? debtReport.items[debtCursor++] : undefined
    const debtItem =
      indexedDebt && indexedDebt.id === item.id
        ? indexedDebt
        : isActive
          ? debtById.get(item.id)
          : undefined
    return buildSingleChainRow(item, watermark, debtItem, sortedEntities, themeMap.get(item.id) ?? [])
  })

  const minChapter = allRows.length > 0 ? Math.min(...allRows.map((r) => r.startChapter)) : 1
  const maxChapter = Math.max(watermark, ...allRows.map((r) => r.endChapter), 1)
  const presets = buildChapterWindowPresets(minChapter, maxChapter)

  const charCount = new Map<string, number>()
  let open = 0
  let critical = 0
  let warning = 0
  let resolved = 0
  let abandoned = 0
  for (const row of allRows) {
    if (row.item.status === "planted" || row.item.status === "advanced") open += 1
    if (row.debtLevel === "critical") critical += 1
    if (row.debtLevel === "warning") warning += 1
    if (row.item.status === "resolved") resolved += 1
    if (row.item.status === "abandoned") abandoned += 1
    for (const ch of row.inferredCharacters) {
      charCount.set(ch, (charCount.get(ch) ?? 0) + 1)
    }
  }

  const availableCharacters = Array.from(charCount.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name)

  return {
    allRows,
    minChapter,
    maxChapter,
    watermark,
    debtReport,
    presets,
    availableCharacters,
    counts: { total: allRows.length, open, critical, warning, resolved, abandoned },
  }
}

/** 阶段 2：在已建索引上执行轻量级状态/窗口/人物/搜索过滤与排序（零实体匹配与 n-gram 重算）。 */
export function filterForeshadowingChainModel(params: {
  readonly index: ForeshadowingChainIndex
  readonly statusFilter?: ForeshadowingVisualStatusFilter
  readonly windowId?: string
  readonly characterFilter?: string | null
  readonly searchQuery?: string
  readonly sortBy?: ForeshadowingChainSort
}): ForeshadowingChainModel {
  const {
    index,
    statusFilter = "all",
    windowId = "all",
    characterFilter = null,
    searchQuery = "",
    sortBy = "urgency",
  } = params
  const activePreset = index.presets.find((p) => p.id === windowId) ?? index.presets[0]
  const filtered = index.allRows.filter((row) => {
    if (!matchesStatusFilter(row, statusFilter)) return false
    if (characterFilter && !row.inferredCharacters.includes(characterFilter)) return false
    if (!matchesSearch(row, searchQuery)) return false
    if (activePreset && activePreset.kind !== "all" && !rowIntersectsWindow(row, activePreset.start, activePreset.end)) {
      return false
    }
    return true
  })

  return {
    ...index,
    rows: sortChainRows(filtered, sortBy),
    viewStartChapter: activePreset?.start ?? index.minChapter,
    viewEndChapter: activePreset?.end ?? index.maxChapter,
  }
}

/** 构造伏笔时间链条模型（全量衍生指标 + 窗口/状态/人物/搜索过滤）。 */
export function buildForeshadowingChainModel(params: {
  readonly items: readonly Foreshadowing[]
  readonly anchor?: number | null
  readonly knownEntities?: readonly string[]
  readonly themeStopWords?: readonly string[]
  readonly statusFilter?: ForeshadowingVisualStatusFilter
  readonly windowId?: string
  readonly characterFilter?: string | null
  readonly searchQuery?: string
  readonly sortBy?: ForeshadowingChainSort
}): ForeshadowingChainModel {
  const index = buildForeshadowingChainIndex({
    items: params.items,
    anchor: params.anchor,
    knownEntities: params.knownEntities,
    themeStopWords: params.themeStopWords,
  })
  return filterForeshadowingChainModel({
    index,
    statusFilter: params.statusFilter,
    windowId: params.windowId,
    characterFilter: params.characterFilter,
    searchQuery: params.searchQuery,
    sortBy: params.sortBy,
  })
}

function createBranchSummary(
  id: string,
  label: string,
  kind: ForeshadowingTreeGroupBy,
  isFallback: boolean,
  rows: ForeshadowingChainRow[],
): ForeshadowingTreeBranch {
  let openCount = 0
  let criticalCount = 0
  let warningCount = 0
  let resolvedCount = 0
  let minChapter = Number.POSITIVE_INFINITY
  let maxChapter = 1
  for (const r of rows) {
    if (r.item.status === "planted" || r.item.status === "advanced") openCount += 1
    if (r.debtLevel === "critical") criticalCount += 1
    if (r.debtLevel === "warning") warningCount += 1
    if (r.item.status === "resolved") resolvedCount += 1
    if (r.startChapter < minChapter) minChapter = r.startChapter
    if (r.endChapter > maxChapter) maxChapter = r.endChapter
  }
  return {
    id,
    label,
    kind,
    isFallback,
    rows,
    openCount,
    criticalCount,
    warningCount,
    resolvedCount,
    minChapter: Number.isFinite(minChapter) ? minChapter : 1,
    maxChapter,
  }
}

function getVolumeBucket(plantedChapter: number, step: number): { id: string; start: number; end: number } {
  const idx = Math.floor((Math.max(1, plantedChapter) - 1) / step)
  const start = idx * step + 1
  const end = start + step - 1
  return { id: `vol:${start}-${end}`, start, end }
}

/** 按人物 / 起埋卷段 / 事件主题脉络聚类生成剧情伏笔树。 */
export function buildForeshadowingTreeModel(params: {
  readonly rows: readonly ForeshadowingChainRow[]
  readonly groupBy: ForeshadowingTreeGroupBy
  readonly maxChapter: number
  readonly fallbackLabel: string
  readonly formatVolumeLabel: (index: number, start: number, end: number) => string
}): ForeshadowingTreeModel {
  const { rows, groupBy, maxChapter, fallbackLabel, formatVolumeLabel } = params
  const safeMaxChapter = normalizePositiveChapter(maxChapter, 1)
  const buckets = new Map<string, { label: string; isFallback: boolean; order: number; rows: ForeshadowingChainRow[] }>()
  const volumeStep = safeMaxChapter > 240 ? 50 : safeMaxChapter > 90 ? 30 : 20

  const addToBucket = (id: string, label: string, isFallback: boolean, order: number, row: ForeshadowingChainRow) => {
    const existing = buckets.get(id)
    if (existing) {
      existing.rows.push(row)
    } else {
      buckets.set(id, { label, isFallback, order, rows: [row] })
    }
  }

  for (const row of rows) {
    if (groupBy === "volume") {
      const vol = getVolumeBucket(row.startChapter, volumeStep)
      const clampedEnd = Math.min(Math.max(safeMaxChapter, vol.start), vol.end)
      const volIndex = Math.floor((vol.start - 1) / volumeStep) + 1
      addToBucket(vol.id, formatVolumeLabel(volIndex, vol.start, clampedEnd), false, vol.start, row)
    } else if (groupBy === "character") {
      if (row.inferredCharacters.length === 0) {
        addToBucket("char:__fallback__", fallbackLabel, true, Number.MAX_SAFE_INTEGER, row)
      } else {
        const primary = row.inferredCharacters[0]
        addToBucket(`char:${primary}`, primary, false, 0, row)
      }
    } else {
      if (row.inferredThemes.length === 0) {
        addToBucket("theme:__fallback__", fallbackLabel, true, Number.MAX_SAFE_INTEGER, row)
      } else {
        const primary = row.inferredThemes[0]
        addToBucket(`theme:${primary}`, primary, false, 0, row)
      }
    }
  }

  const branches = Array.from(buckets.entries())
    .sort(([, a], [, b]) => {
      if (a.isFallback !== b.isFallback) return a.isFallback ? 1 : -1
      if (groupBy === "volume") return a.order - b.order
      return b.rows.length - a.rows.length || a.label.localeCompare(b.label)
    })
    .map(([id, entry]) => createBranchSummary(id, entry.label, groupBy, entry.isFallback, entry.rows))

  // 默认自动展开前 3 个主枝干或至多 24 个叶节点预算（任一达标即止），200+ 条大书也能清爽开局
  const defaultExpandedIds: string[] = []
  let leafBudget = 24
  for (const branch of branches) {
    if (defaultExpandedIds.length >= 3 || leafBudget <= 0) break
    if (branch.isFallback && branches.length > 1) continue
    defaultExpandedIds.push(branch.id)
    leafBudget -= branch.rows.length
  }
  if (defaultExpandedIds.length === 0 && branches.length > 0) {
    defaultExpandedIds.push(branches[0].id)
  }

  return { groupBy, branches, totalRows: rows.length, defaultExpandedIds }
}

const FLOW_BRANCH_X = 270
const FLOW_LEAF_X = 560
const FLOW_MILESTONE_START_X = 870
const FLOW_LEAF_GAP_Y = 74
const FLOW_COLLAPSED_BRANCH_GAP_Y = 92
const FLOW_BRANCH_BLOCK_PAD_Y = 28

function normalizeFlowLayoutScale(scale?: number): number {
  return typeof scale === "number" && Number.isFinite(scale) && scale > 1 ? scale : 1
}

function resolveFlowLayoutMetrics(layoutScale?: number) {
  const scale = normalizeFlowLayoutScale(layoutScale)
  return {
    scale,
    branchX: Math.round(FLOW_BRANCH_X * scale),
    leafX: Math.round(FLOW_LEAF_X * scale),
    leafGapY: Math.round(FLOW_LEAF_GAP_Y * scale),
    collapsedBranchGapY: Math.round(FLOW_COLLAPSED_BRANCH_GAP_Y * scale),
    branchBlockPadY: Math.round(FLOW_BRANCH_BLOCK_PAD_Y * scale),
    branchHeightEst: Math.round(64 * scale),
    rootHalfHeight: Math.round(42 * scale),
  }
}

/** 当选中叶节点落于截断溢出区时返回其 ID，供基础布局将其置入可见叶列表。 */
export function resolveOverflowPinnedItemId(
  tree: ForeshadowingTreeModel,
  expandedBranchIds: ReadonlySet<string>,
  selectedItemId: string | null,
): string | null {
  if (!selectedItemId) return null
  for (const branch of tree.branches) {
    if (!expandedBranchIds.has(branch.id)) continue
    if (branch.rows.length <= MAX_LEAVES_PER_BRANCH_CANVAS) continue
    const idx = branch.rows.findIndex((row) => row.item.id === selectedItemId)
    if (idx >= MAX_LEAVES_PER_BRANCH_CANVAS) return selectedItemId
  }
  return null
}

function selectVisibleBranchRows(
  rows: readonly ForeshadowingChainRow[],
  pinnedItemId: string | null,
): { readonly visibleRows: readonly ForeshadowingChainRow[]; readonly hiddenCount: number } {
  if (rows.length <= MAX_LEAVES_PER_BRANCH_CANVAS) {
    return { visibleRows: rows, hiddenCount: 0 }
  }
  const hiddenCount = rows.length - MAX_LEAVES_PER_BRANCH_CANVAS
  const sliced = rows.slice(0, MAX_LEAVES_PER_BRANCH_CANVAS)
  if (!pinnedItemId || sliced.some((row) => row.item.id === pinnedItemId)) {
    return { visibleRows: sliced, hiddenCount }
  }
  const pinnedRow = rows.find((row) => row.item.id === pinnedItemId)
  if (!pinnedRow) {
    return { visibleRows: sliced, hiddenCount }
  }
  return {
    visibleRows: [...rows.slice(0, MAX_LEAVES_PER_BRANCH_CANVAS - 1), pinnedRow],
    hiddenCount,
  }
}

/** 构造不含选中态与里程碑的稳定基础布局，避免切换选中项时重建未变更节点对象。 */
export function buildForeshadowingFlowGraphBase(params: {
  readonly tree: ForeshadowingTreeModel
  readonly expandedBranchIds: ReadonlySet<string>
  readonly pinnedItemId?: string | null
  readonly rootTitle: string
  readonly totalOpen: number
  readonly totalResolved: number
  readonly totalCritical: number
  readonly layoutScale?: number
}): ForeshadowingFlowBaseGraph {
  const {
    tree, expandedBranchIds, pinnedItemId = null, rootTitle, totalOpen, totalResolved, totalCritical, layoutScale,
  } = params
  const m = resolveFlowLayoutMetrics(layoutScale)
  if (tree.branches.length === 0) {
    return { nodes: [], edges: [], leafMetaByItemId: new Map(), layoutScale: m.scale }
  }
  const { scale, branchX, leafX, leafGapY, collapsedBranchGapY, branchBlockPadY, branchHeightEst, rootHalfHeight } = m

  const nodes: ForeshadowingTreeFlowNode[] = []
  const edges: Edge[] = []
  const leafMetaByItemId = new Map<string, ForeshadowingFlowLeafMeta>()

  // 先预留 root 位置，确保 leafMetaByItemId 的 nodeIndex 与最终数组一致
  nodes.push({
    id: "root",
    type: "rootNode",
    position: { x: 24, y: 60 },
    data: {
      title: rootTitle,
      total: tree.totalRows,
      open: totalOpen,
      resolved: totalResolved,
      critical: totalCritical,
    },
  })

  let cursorY = 30
  const branchCenters: number[] = []

  for (const branch of tree.branches) {
    const isExpanded = expandedBranchIds.has(branch.id)
    const { visibleRows, hiddenCount } = isExpanded
      ? selectVisibleBranchRows(branch.rows, pinnedItemId)
      : { visibleRows: [] as readonly ForeshadowingChainRow[], hiddenCount: 0 }
    const slotCount = visibleRows.length + (hiddenCount > 0 ? 1 : 0)
    const blockHeight = slotCount > 0 ? slotCount * leafGapY : collapsedBranchGapY
    const branchY = cursorY + Math.max(0, (blockHeight - branchHeightEst) / 2)
    branchCenters.push(branchY + branchHeightEst / 2)

    const branchNodeId = `branch::${branch.id}`
    nodes.push({
      id: branchNodeId,
      type: "branchNode",
      position: { x: branchX, y: branchY },
      data: {
        branchId: branch.id,
        label: branch.label,
        count: branch.rows.length,
        openCount: branch.openCount,
        criticalCount: branch.criticalCount,
        resolvedCount: branch.resolvedCount,
        expanded: isExpanded,
        isFallback: branch.isFallback,
        chapterRange: `Ch.${branch.minChapter}–${branch.maxChapter}`,
        hiddenCount,
      },
    })
    edges.push({
      id: `edge::root->${branch.id}`,
      source: "root",
      target: branchNodeId,
      type: "smoothstep",
      animated: branch.criticalCount > 0,
    })

    visibleRows.forEach((row, idx) => {
      const leafY = cursorY + idx * leafGapY
      const leafId = `leaf::${row.item.id}`
      const nodeIndex = nodes.length
      nodes.push({
        id: leafId,
        type: "leafNode",
        position: { x: leafX, y: leafY },
        data: {
          itemId: row.item.id,
          name: row.item.name,
          status: row.item.status,
          debtLevel: row.debtLevel,
          plantedChapter: row.startChapter,
          advanceCount: row.milestones.filter((m) => m.kind === "advanced").length,
          endChapter: row.endChapter,
          staleChapters: row.staleChapters,
          selected: false,
        },
      })
      leafMetaByItemId.set(row.item.id, { nodeIndex, leafId, leafY, row })
      edges.push({
        id: `edge::${branch.id}->${row.item.id}`,
        source: branchNodeId,
        target: leafId,
        type: "smoothstep",
      })
    })

    if (hiddenCount > 0) {
      const overflowId = `overflow::${branch.id}`
      const overflowY = cursorY + visibleRows.length * leafGapY + 6
      nodes.push({
        id: overflowId,
        type: "overflowNode",
        position: { x: leafX, y: overflowY },
        data: {
          branchId: branch.id,
          hiddenCount,
          visibleCount: visibleRows.length,
          totalCount: branch.rows.length,
        },
      })
      edges.push({
        id: `edge::${branch.id}->overflow`,
        source: branchNodeId,
        target: overflowId,
        type: "smoothstep",
      })
    }

    cursorY += blockHeight + branchBlockPadY
  }

  const rootY =
    branchCenters.length > 0
      ? (branchCenters[0] + branchCenters[branchCenters.length - 1]) / 2 - rootHalfHeight
      : 60
  nodes[0] = {
    ...(nodes[0] as Node<RootTreeNodeData, "rootNode">),
    position: { x: 24, y: Math.max(24, rootY) },
  }

  return { nodes, edges, leafMetaByItemId, layoutScale: scale }
}

/** 仅按需浅更新被选中叶节点并附加里程碑链，所有未变更节点严格保持原对象引用。 */
export function applyForeshadowingFlowSelection(
  base: ForeshadowingFlowBaseGraph,
  selectedItemId: string | null,
): ForeshadowingFlowSelectionResult {
  if (base.nodes.length === 0) {
    return { nodes: [], edges: [], milestoneEdges: [], milestoneCount: 0 }
  }
  const meta = selectedItemId ? base.leafMetaByItemId.get(selectedItemId) : undefined
  if (!meta) {
    return {
      nodes: [...base.nodes],
      edges: [...base.edges],
      milestoneEdges: [],
      milestoneCount: 0,
    }
  }

  const nodes = [...base.nodes]
  const targetLeaf = nodes[meta.nodeIndex] as Node<LeafTreeNodeData, "leafNode">
  nodes[meta.nodeIndex] = {
    ...targetLeaf,
    data: { ...targetLeaf.data, selected: true },
  }

  const scale = normalizeFlowLayoutScale(base.layoutScale)
  const milestoneStartX = Math.round(FLOW_MILESTONE_START_X * scale)
  const milestoneStepX = Math.round(136 * scale)
  const milestoneEdges: Edge[] = []
  let prevId = meta.leafId
  const visibleMilestones = meta.row.milestones.slice(0, 8)
  visibleMilestones.forEach((m, mIdx) => {
    const mId = `ms::${meta.row.item.id}::${mIdx}`
    nodes.push({
      id: mId,
      type: "milestoneNode",
      position: { x: milestoneStartX + mIdx * milestoneStepX, y: meta.leafY + 6 },
      data: {
        itemId: meta.row.item.id,
        kind: m.kind,
        chapter: m.chapter,
        staleSpan: m.staleSpan,
      },
    })
    milestoneEdges.push({
      id: `edge::${prevId}->${mId}`,
      source: prevId,
      target: mId,
      type: "straight",
      animated: m.kind === "overdue",
    })
    prevId = mId
  })

  return {
    nodes,
    edges: [...base.edges, ...milestoneEdges],
    milestoneEdges,
    milestoneCount: visibleMilestones.length,
  }
}

/** 为 `@xyflow/react` 生成水平思维导图式剧情伏笔树节点与连线布局。 */
export function buildForeshadowingFlowGraph(params: {
  readonly tree: ForeshadowingTreeModel
  readonly expandedBranchIds: ReadonlySet<string>
  readonly selectedItemId: string | null
  readonly rootTitle: string
  readonly totalOpen: number
  readonly totalResolved: number
  readonly totalCritical: number
  readonly layoutScale?: number
}): ForeshadowingFlowGraph {
  const pinnedItemId = resolveOverflowPinnedItemId(
    params.tree,
    params.expandedBranchIds,
    params.selectedItemId,
  )
  const base = buildForeshadowingFlowGraphBase({
    tree: params.tree,
    expandedBranchIds: params.expandedBranchIds,
    pinnedItemId,
    rootTitle: params.rootTitle,
    totalOpen: params.totalOpen,
    totalResolved: params.totalResolved,
    totalCritical: params.totalCritical,
    layoutScale: params.layoutScale,
  })
  const applied = applyForeshadowingFlowSelection(base, params.selectedItemId)
  return { nodes: applied.nodes, edges: applied.edges }
}
