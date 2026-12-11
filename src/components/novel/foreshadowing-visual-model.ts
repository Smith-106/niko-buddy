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
import type { Foreshadowing, ForeshadowingStatus } from "@/lib/novel/memory"

export type ForeshadowingDebtLevel = "critical" | "warning" | "normal" | "resolved" | "abandoned"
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

export interface ForeshadowingChainModel {
  readonly rows: readonly ForeshadowingChainRow[]
  readonly allRows: readonly ForeshadowingChainRow[]
  readonly minChapter: number
  readonly maxChapter: number
  readonly viewStartChapter: number
  readonly viewEndChapter: number
  readonly watermark: number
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
  | Node<MilestoneTreeNodeData, "milestoneNode">

export interface ForeshadowingFlowGraph {
  readonly nodes: ForeshadowingTreeFlowNode[]
  readonly edges: Edge[]
}

const PLANTED_STALE_THRESHOLD = 5
const ADVANCED_STALE_THRESHOLD = 10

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
  return Number.isFinite(num) && num >= 1 ? num : fallback
}

function dedupeSortedChapters(chapters: readonly number[]): number[] {
  const set = new Set<number>()
  for (const ch of chapters) {
    if (typeof ch === "number" && Number.isFinite(ch) && ch >= 1) {
      set.add(Math.floor(ch))
    }
  }
  return Array.from(set).sort((a, b) => a - b)
}

/** 结合伏笔记录与参考锚点计算当前书籍章节水位。 */
export function resolveForeshadowingWatermark(
  items: readonly Foreshadowing[],
  anchor?: number | null,
): number {
  let maxCh = typeof anchor === "number" && Number.isFinite(anchor) && anchor >= 1 ? Math.floor(anchor) : 1
  for (const item of items) {
    maxCh = Math.max(maxCh, normalizePositiveChapter(item.plantedChapter, 1))
    for (const ch of safeList(item.advancedChapters)) {
      maxCh = Math.max(maxCh, normalizePositiveChapter(ch, 1))
    }
    if (item.resolvedChapter !== undefined) {
      maxCh = Math.max(maxCh, normalizePositiveChapter(item.resolvedChapter, 1))
    }
  }
  return maxCh
}

function classifyDebtLevel(
  status: ForeshadowingStatus,
  plantedChapter: number,
  lastAdvancedChapter: number | undefined,
  watermark: number,
): { debtLevel: ForeshadowingDebtLevel; staleChapters: number } {
  if (status === "resolved") return { debtLevel: "resolved", staleChapters: 0 }
  if (status === "abandoned") return { debtLevel: "abandoned", staleChapters: 0 }
  const chaptersSincePlanted = Math.max(0, watermark - plantedChapter)
  const chaptersSinceAdvanced =
    lastAdvancedChapter !== undefined ? Math.max(0, watermark - lastAdvancedChapter) : chaptersSincePlanted
  if (status === "planted" && chaptersSincePlanted >= PLANTED_STALE_THRESHOLD) {
    return { debtLevel: "critical", staleChapters: chaptersSincePlanted }
  }
  if (status === "advanced" && lastAdvancedChapter !== undefined && chaptersSinceAdvanced >= ADVANCED_STALE_THRESHOLD) {
    return { debtLevel: "warning", staleChapters: chaptersSinceAdvanced }
  }
  if (status === "advanced" && lastAdvancedChapter === undefined && chaptersSincePlanted >= ADVANCED_STALE_THRESHOLD) {
    return { debtLevel: "warning", staleChapters: chaptersSincePlanted }
  }
  return { debtLevel: "normal", staleChapters: chaptersSinceAdvanced }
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
  sortedEntities: readonly string[],
  themes: readonly string[],
): ForeshadowingChainRow {
  const planted = normalizePositiveChapter(item.plantedChapter, 1)
  const rawAdvanced = dedupeSortedChapters(safeList(item.advancedChapters)).filter((ch) => ch > planted)
  const resolved =
    item.status === "resolved"
      ? normalizePositiveChapter(item.resolvedChapter ?? rawAdvanced[rawAdvanced.length - 1] ?? planted, planted)
      : undefined
  const filteredAdvanced = resolved !== undefined ? rawAdvanced.filter((ch) => ch < resolved) : rawAdvanced
  const lastAdvanced = filteredAdvanced.length > 0 ? filteredAdvanced[filteredAdvanced.length - 1] : undefined
  const { debtLevel, staleChapters } = classifyDebtLevel(item.status, planted, lastAdvanced, watermark)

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

/** 按全书跨度生成自适应章节滑窗预设（全书 + 分卷区间 + 最近 30 章）。 */
export function buildChapterWindowPresets(minChapter: number, maxChapter: number): ChapterWindowPreset[] {
  const safeMin = Math.max(1, Math.floor(minChapter))
  const safeMax = Math.max(safeMin, Math.floor(maxChapter))
  const presets: ChapterWindowPreset[] = [{ id: "all", start: safeMin, end: safeMax, kind: "all" }]
  const totalSpan = safeMax - safeMin + 1
  if (totalSpan <= 40) return presets

  const step = totalSpan > 240 ? 60 : totalSpan > 120 ? 50 : 30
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
  const {
    items,
    anchor = null,
    knownEntities = [],
    themeStopWords,
    statusFilter = "all",
    windowId = "all",
    characterFilter = null,
    searchQuery = "",
    sortBy = "urgency",
  } = params

  const watermark = resolveForeshadowingWatermark(items, anchor)
  const sortedEntities = Array.from(
    new Set(knownEntities.map((e) => e.trim()).filter((e) => e.length >= 2)),
  ).sort((a, b) => b.length - a.length)
  const stopWords = buildStopWordSet(themeStopWords)
  const themeMap = buildThemeAssignment(items, stopWords)

  const allRows = items.map((item) =>
    buildSingleChainRow(item, watermark, sortedEntities, themeMap.get(item.id) ?? []),
  )

  const minChapter = allRows.length > 0 ? Math.min(...allRows.map((r) => r.startChapter)) : 1
  const maxChapter = Math.max(watermark, ...allRows.map((r) => r.endChapter), 1)
  const presets = buildChapterWindowPresets(minChapter, maxChapter)
  const activePreset = presets.find((p) => p.id === windowId) ?? presets[0]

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

  const filtered = allRows.filter((row) => {
    if (!matchesStatusFilter(row, statusFilter)) return false
    if (characterFilter && !row.inferredCharacters.includes(characterFilter)) return false
    if (!matchesSearch(row, searchQuery)) return false
    if (activePreset && activePreset.kind !== "all" && !rowIntersectsWindow(row, activePreset.start, activePreset.end)) {
      return false
    }
    return true
  })

  return {
    rows: sortChainRows(filtered, sortBy),
    allRows,
    minChapter,
    maxChapter,
    viewStartChapter: activePreset?.start ?? minChapter,
    viewEndChapter: activePreset?.end ?? maxChapter,
    watermark,
    presets,
    availableCharacters,
    counts: { total: allRows.length, open, critical, warning, resolved, abandoned },
  }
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
  const buckets = new Map<string, { label: string; isFallback: boolean; order: number; rows: ForeshadowingChainRow[] }>()
  const volumeStep = maxChapter > 240 ? 50 : maxChapter > 90 ? 30 : 20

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
      const clampedEnd = Math.min(Math.max(maxChapter, vol.start), vol.end)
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

  // 默认自动展开前 3 个主枝干（上限约 24 个叶节点），200+ 条大书也能清爽开局
  const defaultExpandedIds: string[] = []
  let leafBudget = 24
  for (const branch of branches) {
    if (defaultExpandedIds.length >= 3 && leafBudget <= 0) break
    if (branch.isFallback && branches.length > 1) continue
    defaultExpandedIds.push(branch.id)
    leafBudget -= branch.rows.length
  }
  if (defaultExpandedIds.length === 0 && branches.length > 0) {
    defaultExpandedIds.push(branches[0].id)
  }

  return { groupBy, branches, totalRows: rows.length, defaultExpandedIds }
}

const MAX_LEAVES_PER_BRANCH_CANVAS = 18

/** 为 `@xyflow/react` 生成水平思维导图式剧情伏笔树节点与连线布局。 */
export function buildForeshadowingFlowGraph(params: {
  readonly tree: ForeshadowingTreeModel
  readonly expandedBranchIds: ReadonlySet<string>
  readonly selectedItemId: string | null
  readonly rootTitle: string
  readonly totalOpen: number
  readonly totalResolved: number
  readonly totalCritical: number
}): ForeshadowingFlowGraph {
  const { tree, expandedBranchIds, selectedItemId, rootTitle, totalOpen, totalResolved, totalCritical } = params
  if (tree.branches.length === 0) return { nodes: [], edges: [] }

  const nodes: ForeshadowingTreeFlowNode[] = []
  const edges: Edge[] = []

  const branchX = 270
  const leafX = 560
  const milestoneStartX = 870
  const leafGapY = 74
  const collapsedBranchGapY = 92
  const branchBlockPadY = 28

  let cursorY = 30
  const branchCenters: number[] = []

  for (const branch of tree.branches) {
    const isExpanded = expandedBranchIds.has(branch.id)
    const visibleRows = isExpanded ? branch.rows.slice(0, MAX_LEAVES_PER_BRANCH_CANVAS) : []
    const blockHeight = visibleRows.length > 0 ? visibleRows.length * leafGapY : collapsedBranchGapY
    const branchY = cursorY + Math.max(0, (blockHeight - 64) / 2)
    branchCenters.push(branchY + 32)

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
      const isSelected = row.item.id === selectedItemId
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
          selected: isSelected,
        },
      })
      edges.push({
        id: `edge::${branch.id}->${row.item.id}`,
        source: branchNodeId,
        target: leafId,
        type: "smoothstep",
      })

      if (isSelected) {
        let prevId = leafId
        row.milestones.slice(0, 8).forEach((m, mIdx) => {
          const mId = `ms::${row.item.id}::${mIdx}`
          nodes.push({
            id: mId,
            type: "milestoneNode",
            position: { x: milestoneStartX + mIdx * 136, y: leafY + 6 },
            data: {
              itemId: row.item.id,
              kind: m.kind,
              chapter: m.chapter,
              staleSpan: m.staleSpan,
            },
          })
          edges.push({
            id: `edge::${prevId}->${mId}`,
            source: prevId,
            target: mId,
            type: "straight",
            animated: m.kind === "overdue",
          })
          prevId = mId
        })
      }
    })

    cursorY += blockHeight + branchBlockPadY
  }

  const rootY =
    branchCenters.length > 0
      ? (branchCenters[0] + branchCenters[branchCenters.length - 1]) / 2 - 42
      : 60

  nodes.unshift({
    id: "root",
    type: "rootNode",
    position: { x: 24, y: Math.max(24, rootY) },
    data: {
      title: rootTitle,
      total: tree.totalRows,
      open: totalOpen,
      resolved: totalResolved,
      critical: totalCritical,
    },
  })

  return { nodes, edges }
}
