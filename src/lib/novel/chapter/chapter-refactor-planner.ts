// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors
/**
 * #142.1 只读章号结构重构规划器（严格零写盘、零 canon 静态依赖）。
 *
 * - 支持 insert / split / merge / renumber 四类操作生成确定性 ChapterRemapTable；
 * - 扫描 Phase-3 四域容器（characters/plot/ledgers/summaries-store.json）并自动回退旧分散真源；
 * - 扫描 timeline.json / outline-model.json / status.json / snapshots 与正文/大纲「第N章」引用。
 */

import { listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

export type RefactorDomainId = "characters" | "plot" | "ledgers" | "summaries"

export type ChapterRefactorOperation =
  | { readonly kind: "insert"; readonly atChapter: number; readonly count?: number }
  | { readonly kind: "split"; readonly targetChapter: number; readonly parts?: number }
  | { readonly kind: "merge"; readonly sourceChapters: readonly number[]; readonly targetChapter?: number }
  | { readonly kind: "renumber"; readonly startChapter?: number; readonly explicitMapping?: Readonly<Record<number, number>> }

export type ChapterRemapAction =
  | "keep"
  | "shift"
  | "insert"
  | "split_primary"
  | "split_extra"
  | "merge_target"
  | "merged_into"
  | "renumber"

export interface ChapterRemapEntry {
  readonly oldChapter: number | null
  readonly newChapter: number | null
  readonly action: ChapterRemapAction
  readonly note: string
}

export interface ChapterRemapTable {
  readonly operation: ChapterRefactorOperation
  readonly existingChapters: readonly number[]
  readonly entries: readonly ChapterRemapEntry[]
  readonly oldToNew: Readonly<Record<number, number>>
  readonly addedChapters: readonly number[]
  readonly mergedAwayChapters: readonly number[]
  readonly changedCount: number
  readonly warnings: readonly string[]
}

export interface ChapterTextDocument {
  readonly path: string
  readonly kind: "chapter" | "outline" | "wiki" | "draft"
  readonly chapterNumber?: number
  readonly content: string
}

export interface SnapshotFileRef {
  readonly path: string
  readonly chapterNumber: number
}

export interface ChapterRefactorScanInput {
  readonly projectPath?: string
  readonly existingChapters: readonly number[]
  readonly documents?: readonly ChapterTextDocument[]
  readonly snapshots?: readonly SnapshotFileRef[]
  readonly domainContainers?: Partial<Record<RefactorDomainId, Record<string, unknown> | null>>
  readonly legacyStores?: Readonly<Record<string, Record<string, unknown> | null>>
  readonly timeline?: Record<string, unknown> | null
  readonly outlineModel?: Record<string, unknown> | null
  readonly status?: Record<string, unknown> | null
}

export interface ChapterReferenceMatch {
  readonly path: string
  readonly documentKind: ChapterTextDocument["kind"]
  readonly line: number
  readonly rawText: string
  readonly referencedChapter: number
  readonly remappedChapter: number
  readonly snippet: string
}

export type ImpactStoreDomain =
  | RefactorDomainId
  | "timeline"
  | "outline"
  | "status"
  | "snapshots"
  | "chapters"

export interface StoreImpactItem {
  readonly sourceId: string
  readonly domain: ImpactStoreDomain
  readonly storageMode: "container" | "legacy" | "standalone" | "missing"
  readonly filePath: string
  readonly affectedRecordCount: number
  readonly affectedFieldCount: number
  readonly affectedChapters: readonly number[]
  readonly sampleHints: readonly string[]
}

export interface ChapterRefactorImpactSummary {
  readonly affectedChapterFiles: number
  readonly affectedSnapshots: number
  readonly affectedForeshadowing: number
  readonly affectedCharacterSlices: number
  readonly affectedLedgerRecords: number
  readonly affectedSummaryRecords: number
  readonly affectedTimelineEntries: number
  readonly affectedOutlineChapters: number
  readonly affectedStatusRefs: number
  readonly affectedCrossReferences: number
  readonly totalImpactedStores: number
  readonly totalImpactedFields: number
  readonly riskLevel: "low" | "medium" | "high"
}

export interface ChapterRefactorPlan {
  readonly schemaVersion: 1
  readonly readonlyPreviewOnly: true
  readonly generatedAt: string
  readonly remapTable: ChapterRemapTable
  readonly storeImpacts: readonly StoreImpactItem[]
  readonly crossReferences: readonly ChapterReferenceMatch[]
  readonly summary: ChapterRefactorImpactSummary
  readonly textReport: string
}

export interface ProjectRefactorScanLoadResult {
  readonly input: ChapterRefactorScanInput
  readonly skippedFiles: number
  readonly truncated: boolean
}

interface DomainSliceMeta {
  readonly domain: RefactorDomainId
  readonly containerFile: string
  readonly sliceKey: string
  readonly legacyFile: string
}

interface SliceAcc {
  records: number
  fields: number
  chapters: Set<number>
  hints: string[]
}

const DOMAIN_CONTAINER_FILES: Readonly<Record<RefactorDomainId, string>> = {
  characters: "characters-store.json",
  plot: "plot-store.json",
  ledgers: "ledgers-store.json",
  summaries: "summaries-store.json",
}

const DOMAIN_SLICE_TABLE: readonly DomainSliceMeta[] = [
  { domain: "characters", containerFile: "characters-store.json", sliceKey: "characterStates", legacyFile: "character-states.json" },
  { domain: "characters", containerFile: "characters-store.json", sliceKey: "cognitionState", legacyFile: "cognition-state.json" },
  { domain: "characters", containerFile: "characters-store.json", sliceKey: "encounterMatrix", legacyFile: "encounter-matrix.json" },
  { domain: "plot", containerFile: "plot-store.json", sliceKey: "foreshadowing", legacyFile: "foreshadowing-tracker.json" },
  { domain: "plot", containerFile: "plot-store.json", sliceKey: "subplotBoard", legacyFile: "subplot-board.json" },
  { domain: "ledgers", containerFile: "ledgers-store.json", sliceKey: "emotionalArcs", legacyFile: "emotional-arcs.json" },
  { domain: "ledgers", containerFile: "ledgers-store.json", sliceKey: "resourceLedger", legacyFile: "resource-ledger.json" },
  { domain: "ledgers", containerFile: "ledgers-store.json", sliceKey: "particleLedger", legacyFile: "particle-ledger.json" },
  { domain: "summaries", containerFile: "summaries-store.json", sliceKey: "chapterSummaries", legacyFile: "chapter-summaries.json" },
]

const CN_DIGIT_VALUES: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}
const CN_UNIT_VALUES: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100_000_000 }
const CHAPTER_REF_CN_ARABIC_RE = /第\s*([0-9０-９]{1,5}|[零〇一二两三四五六七八九十百千万亿]{1,12})\s*章/g
const EXCLUDED_DIRS = new Set([".git", "node_modules", "target", "dist", ".niko-buddy", "backups", "exports", "raw", "out"])
const MAX_SCAN_DEPTH = 4
const MAX_SCAN_FILES = 1_500
const MAX_DOC_CHARS = 200_000
const MAX_SAMPLE_HINTS = 6
const READ_CONCURRENCY = 8

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function toPositiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10)
    return parsed > 0 ? parsed : null
  }
  return null
}

function normalizeExistingChapters(chapters: readonly number[]): number[] {
  const unique = new Set<number>()
  for (const ch of chapters) {
    const valid = toPositiveInt(ch)
    if (valid !== null) unique.add(valid)
  }
  return [...unique].sort((a, b) => a - b)
}

function parseChapterNumeralToken(rawToken: string): number | null {
  const normalized = rawToken.normalize("NFKC").trim()
  if (!normalized) return null
  if (/^\d+$/.test(normalized)) return toPositiveInt(normalized)
  if (!/[十百千万亿]/.test(normalized)) {
    let result = 0
    for (const ch of normalized) {
      const digit = CN_DIGIT_VALUES[ch]
      if (digit === undefined) return null
      result = result * 10 + digit
    }
    return result > 0 ? result : null
  }
  let total = 0
  let section = 0
  let currentDigit = 0
  let hasDigit = false
  for (const ch of normalized) {
    const digit = CN_DIGIT_VALUES[ch]
    if (digit !== undefined) {
      currentDigit = digit
      hasDigit = true
      continue
    }
    const unit = CN_UNIT_VALUES[ch]
    if (unit === undefined) return null
    if (unit >= 10000) {
      // 「十万」「十亿」在读取「十」后 hasDigit=false、section=10；不能把缺省 digit 当成 1 叠加成 11*unit
      const sectionValue = section + (hasDigit ? currentDigit : 0)
      const multiplier = sectionValue > 0 ? sectionValue : 1
      total += multiplier * unit
      section = 0
    } else {
      const factor = hasDigit ? currentDigit : 1
      section += factor * unit
    }
    currentDigit = 0
    hasDigit = false
  }
  const value = total + section + (hasDigit ? currentDigit : 0)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function buildInsertRemap(existing: readonly number[], atChapter: number, rawCount?: number): ChapterRemapTable {
  const warnings: string[] = []
  const count = Math.max(1, Math.floor(rawCount ?? 1))
  const pos = Math.max(1, Math.floor(atChapter))
  const entries: ChapterRemapEntry[] = []
  const oldToNew: Record<number, number> = {}
  const addedChapters: number[] = []
  if (existing.length > 0 && pos > existing[existing.length - 1]! + 1) {
    warnings.push(`插入位置第 ${pos} 章大于当前末章 + 1（将产生章号空洞）`)
  }
  for (const ch of existing) {
    if (ch < pos) entries.push({ oldChapter: ch, newChapter: ch, action: "keep", note: "插章位置之前保持不变" })
  }
  for (let offset = 0; offset < count; offset += 1) {
    const inserted = pos + offset
    addedChapters.push(inserted)
    entries.push({ oldChapter: null, newChapter: inserted, action: "insert", note: `新增占位第 ${inserted} 章` })
  }
  for (const ch of existing) {
    if (ch >= pos) {
      oldToNew[ch] = ch + count
      entries.push({ oldChapter: ch, newChapter: ch + count, action: "shift", note: `因插章顺延 +${count}` })
    }
  }
  return {
    operation: { kind: "insert", atChapter: pos, count },
    existingChapters: existing,
    entries,
    oldToNew,
    addedChapters,
    mergedAwayChapters: [],
    changedCount: Object.keys(oldToNew).length + addedChapters.length,
    warnings,
  }
}

function buildSplitRemap(existing: readonly number[], targetChapter: number, rawParts?: number): ChapterRemapTable {
  const warnings: string[] = []
  const target = Math.max(1, Math.floor(targetChapter))
  const parts = Math.max(2, Math.floor(rawParts ?? 2))
  const shift = parts - 1
  const entries: ChapterRemapEntry[] = []
  const oldToNew: Record<number, number> = {}
  const addedChapters: number[] = []
  if (!existing.includes(target)) warnings.push(`拆章目标第 ${target} 章不在现有章节列表中`)

  for (const ch of existing) {
    if (ch < target) {
      entries.push({ oldChapter: ch, newChapter: ch, action: "keep", note: "拆章目标之前保持不变" })
    } else if (ch === target) {
      entries.push({ oldChapter: target, newChapter: target, action: "split_primary", note: `第 ${target} 章拆分为 ${parts} 章（保留首段）` })
      for (let idx = 1; idx < parts; idx += 1) {
        addedChapters.push(target + idx)
        entries.push({ oldChapter: target, newChapter: target + idx, action: "split_extra", note: `由第 ${target} 章拆出的第 ${idx + 1} 段` })
      }
    } else {
      oldToNew[ch] = ch + shift
      entries.push({ oldChapter: ch, newChapter: ch + shift, action: "shift", note: `因拆章顺延 +${shift}` })
    }
  }
  return {
    operation: { kind: "split", targetChapter: target, parts },
    existingChapters: existing,
    entries,
    oldToNew,
    addedChapters,
    mergedAwayChapters: [],
    changedCount: Object.keys(oldToNew).length + parts,
    warnings,
  }
}

function buildMergeRemap(existing: readonly number[], rawSources: readonly number[], rawTarget?: number): ChapterRemapTable {
  const warnings: string[] = []
  const sources = normalizeExistingChapters(rawSources)
  const target = rawTarget && toPositiveInt(rawTarget) ? Math.floor(rawTarget) : (sources[0] ?? 1)
  if (sources.length < 2) warnings.push("并章至少需要指定 2 个不同的有效章号")
  if (sources.length >= 2 && !sources.includes(target)) warnings.push(`目标章第 ${target} 章不在待合并章列表中，将自动吸收所有源章`)
  const missing = sources.filter((ch) => !existing.includes(ch))
  if (missing.length > 0) warnings.push(`待合并章号未在现有章节中出现：${missing.join(", ")}`)
  if (sources.length >= 2 && sources[sources.length - 1]! - sources[0]! + 1 !== sources.length) {
    warnings.push("待合并章号存在非连续跨章，执行迁移前请重点核对中间章的时间线与伏笔")
  }
  const existingSet = new Set(existing)
  const mergedAway = sources.filter((ch) => ch !== target && existingSet.has(ch))
  const mergedAwaySet = new Set(mergedAway)
  const resolvedTarget = target - mergedAway.filter((m) => m < target).length
  const entries: ChapterRemapEntry[] = []
  const oldToNew: Record<number, number> = {}
  let removedBefore = 0

  for (const ch of existing) {
    if (mergedAwaySet.has(ch)) {
      oldToNew[ch] = resolvedTarget
      removedBefore += 1
      entries.push({ oldChapter: ch, newChapter: resolvedTarget, action: "merged_into", note: `并入目标第 ${resolvedTarget} 章` })
      continue
    }
    const next = ch - removedBefore
    if (ch === target) {
      if (next !== ch) oldToNew[ch] = next
      entries.push({ oldChapter: ch, newChapter: next, action: "merge_target", note: `并章吸收目标（并入 ${mergedAway.join("、")} 章）` })
    } else if (next !== ch) {
      oldToNew[ch] = next
      entries.push({ oldChapter: ch, newChapter: next, action: "shift", note: `因并章前移 -${removedBefore}` })
    } else {
      entries.push({ oldChapter: ch, newChapter: ch, action: "keep", note: "保持原章号" })
    }
  }
  return {
    operation: { kind: "merge", sourceChapters: sources, targetChapter: target },
    existingChapters: existing,
    entries,
    oldToNew,
    addedChapters: [],
    mergedAwayChapters: mergedAway,
    changedCount: Object.keys(oldToNew).length + (mergedAway.length > 0 ? 1 : 0),
    warnings,
  }
}

function buildRenumberRemap(
  existing: readonly number[],
  rawStart?: number,
  explicitMapping?: Readonly<Record<number, number>>,
): ChapterRemapTable {
  const warnings: string[] = []
  const start = Math.max(1, Math.floor(rawStart ?? 1))
  const hasExplicit = explicitMapping !== undefined && Object.keys(explicitMapping).length > 0
  const entries: ChapterRemapEntry[] = []
  const oldToNew: Record<number, number> = {}
  const targetOwners = new Map<number, number[]>()

  existing.forEach((ch, idx) => {
    const mappedRaw = hasExplicit ? explicitMapping[ch] : start + idx
    const next = mappedRaw !== undefined ? (toPositiveInt(mappedRaw) ?? ch) : ch
    const owners = targetOwners.get(next) ?? []
    owners.push(ch)
    targetOwners.set(next, owners)
    if (next !== ch) {
      oldToNew[ch] = next
      entries.push({ oldChapter: ch, newChapter: next, action: "renumber", note: hasExplicit ? `显式重编号 ${ch} → ${next}` : `连续重编号 ${ch} → ${next}` })
    } else {
      entries.push({ oldChapter: ch, newChapter: ch, action: "keep", note: "章号未变更" })
    }
  })
  for (const [target, owners] of targetOwners) {
    if (owners.length > 1) warnings.push(`目标章号第 ${target} 章存在映射冲突（来源章：${owners.join(", ")}）`)
  }
  return {
    operation: { kind: "renumber", startChapter: start, ...(hasExplicit ? { explicitMapping } : {}) },
    existingChapters: existing,
    entries,
    oldToNew,
    addedChapters: [],
    mergedAwayChapters: [],
    changedCount: Object.keys(oldToNew).length,
    warnings,
  }
}

function buildChapterRemapTable(existingChapters: readonly number[], operation: ChapterRefactorOperation): ChapterRemapTable {
  const existing = normalizeExistingChapters(existingChapters)
  if (operation.kind === "insert") return buildInsertRemap(existing, operation.atChapter, operation.count)
  if (operation.kind === "split") return buildSplitRemap(existing, operation.targetChapter, operation.parts)
  if (operation.kind === "merge") return buildMergeRemap(existing, operation.sourceChapters, operation.targetChapter)
  return buildRenumberRemap(existing, operation.startChapter, operation.explicitMapping)
}

function collectImpactedChapterSet(remapTable: ChapterRemapTable): Set<number> {
  const impacted = new Set<number>()
  for (const key of Object.keys(remapTable.oldToNew)) {
    const num = toPositiveInt(key)
    if (num !== null) impacted.add(num)
  }
  for (const ch of remapTable.mergedAwayChapters) impacted.add(ch)
  if (remapTable.operation.kind === "split") impacted.add(remapTable.operation.targetChapter)
  if (remapTable.operation.kind === "merge" && remapTable.mergedAwayChapters.length > 0 && remapTable.operation.targetChapter) {
    impacted.add(remapTable.operation.targetChapter)
  }
  return impacted
}

function createAcc(): SliceAcc {
  return { records: 0, fields: 0, chapters: new Set<number>(), hints: [] }
}

function addHint(acc: SliceAcc, hint: string): void {
  if (acc.hints.length < MAX_SAMPLE_HINTS && !acc.hints.includes(hint)) acc.hints.push(hint)
}

function markHit(acc: SliceAcc, value: unknown, impacted: ReadonlySet<number>): boolean {
  const ch = toPositiveInt(value)
  if (ch === null || !impacted.has(ch)) return false
  acc.fields += 1
  acc.chapters.add(ch)
  return true
}

function markFields(acc: SliceAcc, rec: Record<string, unknown>, keys: readonly string[], impacted: ReadonlySet<number>): boolean {
  let hit = false
  for (const key of keys) hit = markHit(acc, rec[key], impacted) || hit
  return hit
}

function markNestedField(acc: SliceAcc, list: unknown, fieldKey: string, impacted: ReadonlySet<number>): boolean {
  if (!Array.isArray(list)) return false
  let hit = false
  for (const item of list) {
    if (isPlainRecord(item)) hit = markHit(acc, item[fieldKey], impacted) || hit
  }
  return hit
}

function markArrayValues(acc: SliceAcc, list: unknown, impacted: ReadonlySet<number>): boolean {
  if (!Array.isArray(list)) return false
  let hit = false
  for (const item of list) hit = markHit(acc, item, impacted) || hit
  return hit
}

function markRecordKeys(acc: SliceAcc, mapObj: unknown, impacted: ReadonlySet<number>): boolean {
  if (!isPlainRecord(mapObj)) return false
  let hit = false
  for (const key of Object.keys(mapObj)) hit = markHit(acc, key, impacted) || hit
  return hit
}

function resolveSlicePayload(
  input: ChapterRefactorScanInput,
  meta: DomainSliceMeta,
): { payload: Record<string, unknown> | null; storageMode: "container" | "legacy" | "missing"; filePath: string } {
  const container = input.domainContainers?.[meta.domain]
  if (isPlainRecord(container) && isPlainRecord(container[meta.sliceKey])) {
    return { payload: container[meta.sliceKey] as Record<string, unknown>, storageMode: "container", filePath: `.novel/${meta.containerFile}` }
  }
  const legacy = input.legacyStores?.[meta.legacyFile]
  if (isPlainRecord(legacy)) {
    return { payload: legacy, storageMode: "legacy", filePath: `.novel/${meta.legacyFile}` }
  }
  return { payload: null, storageMode: "missing", filePath: `.novel/${meta.containerFile}` }
}

function scanCharacterStatesSlice(payload: Record<string, unknown>, impacted: ReadonlySet<number>): SliceAcc {
  const acc = createAcc()
  const list = Array.isArray(payload.characters) ? payload.characters : []
  for (const item of list) {
    if (!isPlainRecord(item)) continue
    let hit = markFields(acc, item, ["lastUpdatedChapter", "lastSeenChapter", "deathChapter"], impacted)
    if (isPlainRecord(item.cultivation)) hit = markNestedField(acc, item.cultivation.milestones, "chapter", impacted) || hit
    hit = markRecordKeys(acc, item.chapterSnapshots, impacted) || hit
    if (hit) {
      acc.records += 1
      addHint(acc, `角色「${typeof item.characterName === "string" ? item.characterName : "未命名角色"}」状态切片`)
    }
  }
  return acc
}

function scanEncounterMatrixSlice(payload: Record<string, unknown>, impacted: ReadonlySet<number>): SliceAcc {
  const acc = createAcc()
  const groups: ReadonlyArray<readonly [string, string]> = [
    ["edges", "见面边"], ["chapterScenes", "共现场景"], ["sparseScenes", "稀疏共现"],
    ["edgeOverrides", "见面覆写"], ["customEdges", "自定义见面边"],
  ]
  for (const [key, label] of groups) {
    const list = Array.isArray(payload[key]) ? payload[key] : []
    for (const item of list) {
      if (isPlainRecord(item) && markHit(acc, item.chapter, impacted)) {
        acc.records += 1
        addHint(acc, `${label} 第${String(item.chapter)}章`)
      }
    }
  }
  return acc
}

function scanForeshadowingSlice(payload: Record<string, unknown>, impacted: ReadonlySet<number>): SliceAcc {
  const acc = createAcc()
  const items = Array.isArray(payload.items) ? payload.items : []
  for (const item of items) {
    if (!isPlainRecord(item)) continue
    let hit = markFields(acc, item, ["plantedChapter", "resolvedChapter", "nextTouchChapter"], impacted)
    hit = markArrayValues(acc, item.advancedChapters, impacted) || hit
    hit = markArrayValues(acc, item.targetPayoffRange, impacted) || hit
    if (hit) {
      acc.records += 1
      const title = typeof item.name === "string" && item.name.trim() ? item.name : String(item.id ?? "伏笔")
      addHint(acc, `伏笔「${title}」`)
    }
  }
  return acc
}

function scanSubplotBoardSlice(payload: Record<string, unknown>, impacted: ReadonlySet<number>): SliceAcc {
  const acc = createAcc()
  const items = Array.isArray(payload.subplots) ? payload.subplots : Array.isArray(payload.items) ? payload.items : []
  for (const item of items) {
    if (!isPlainRecord(item)) continue
    if (markFields(acc, item, ["startChapter", "resolvedChapter", "lastSeenChapter", "targetChapter"], impacted)) {
      acc.records += 1
      const title = typeof item.title === "string" && item.title.trim() ? item.title : String(item.id ?? "支线")
      addHint(acc, `支线「${title}」`)
    }
  }
  return acc
}

function scanEmotionalArcsSlice(payload: Record<string, unknown>, impacted: ReadonlySet<number>): SliceAcc {
  const acc = createAcc()
  const beats = Array.isArray(payload.beats) ? payload.beats : []
  for (const beat of beats) {
    if (isPlainRecord(beat) && markHit(acc, beat.chapterNumber, impacted)) {
      acc.records += 1
      addHint(acc, `情感节拍 ${String(beat.character ?? "")}@第${String(beat.chapterNumber)}章`)
    }
  }
  const debtLedger = Array.isArray(payload.debtLedger) ? payload.debtLedger : []
  for (const entry of debtLedger) {
    if (!isPlainRecord(entry)) continue
    const hit = markHit(acc, entry.lastUpdatedChapter, impacted) || markNestedField(acc, entry.history, "chapter", impacted)
    if (hit) {
      acc.records += 1
      addHint(acc, `情绪债务 ${String(entry.characterName ?? "角色")}`)
    }
  }
  return acc
}

function scanResourceLedgerSlice(payload: Record<string, unknown>, impacted: ReadonlySet<number>): SliceAcc {
  const acc = createAcc()
  const entries = Array.isArray(payload.entries) ? payload.entries : []
  for (const entry of entries) {
    if (!isPlainRecord(entry)) continue
    let hit = markFields(acc, entry, ["acquiredChapter", "lastAuditedChapter"], impacted)
    hit = markNestedField(acc, entry.transferHistory, "fromChapter", impacted) || hit
    hit = markRecordKeys(acc, entry.chapterBalances, impacted) || hit
    if (hit) {
      acc.records += 1
      addHint(acc, `物品台账「${String(entry.item ?? "物品")}」`)
    }
  }
  return acc
}

function scanSimpleChapterEntries(
  payload: Record<string, unknown>,
  listKey: string,
  fieldKey: string,
  labelFn: (item: Record<string, unknown>) => string,
  impacted: ReadonlySet<number>,
): SliceAcc {
  const acc = createAcc()
  const entries = Array.isArray(payload[listKey]) ? payload[listKey] : []
  for (const entry of entries) {
    if (isPlainRecord(entry) && markHit(acc, entry[fieldKey], impacted)) {
      acc.records += 1
      addHint(acc, labelFn(entry))
    }
  }
  return acc
}

function scanSliceByKey(sliceKey: string, payload: Record<string, unknown>, impacted: ReadonlySet<number>): SliceAcc {
  switch (sliceKey) {
    case "characterStates":
      return scanCharacterStatesSlice(payload, impacted)
    case "cognitionState": {
      const acc = createAcc()
      if (markHit(acc, payload.lastUpdatedChapter, impacted)) {
        acc.records = 1
        addHint(acc, `认知账本 lastUpdatedChapter=第${String(payload.lastUpdatedChapter)}章`)
      }
      return acc
    }
    case "encounterMatrix":
      return scanEncounterMatrixSlice(payload, impacted)
    case "foreshadowing":
      return scanForeshadowingSlice(payload, impacted)
    case "subplotBoard":
      return scanSubplotBoardSlice(payload, impacted)
    case "emotionalArcs":
      return scanEmotionalArcsSlice(payload, impacted)
    case "resourceLedger":
      return scanResourceLedgerSlice(payload, impacted)
    case "particleLedger":
      return scanSimpleChapterEntries(payload, "entries", "chapter", (e) => `粒子账本 ${String(e.character ?? "")}:${String(e.name ?? "")}@第${String(e.chapter)}章`, impacted)
    case "chapterSummaries":
      return scanSimpleChapterEntries(payload, "entries", "chapter", (e) => `第${String(e.chapter)}章 摘要条目`, impacted)
    default:
      return createAcc()
  }
}

function toStoreImpact(
  sourceId: string,
  domain: ImpactStoreDomain,
  storageMode: StoreImpactItem["storageMode"],
  filePath: string,
  acc: SliceAcc,
): StoreImpactItem {
  return {
    sourceId,
    domain,
    storageMode,
    filePath,
    affectedRecordCount: acc.records,
    affectedFieldCount: acc.fields,
    affectedChapters: [...acc.chapters].sort((a, b) => a - b),
    sampleHints: acc.hints,
  }
}

function scanTimelineImpact(timeline: Record<string, unknown> | null | undefined, impacted: ReadonlySet<number>): StoreImpactItem {
  const acc = createAcc()
  if (!isPlainRecord(timeline)) {
    return toStoreImpact("timeline.json", "timeline", "missing", ".novel/timeline.json", acc)
  }
  const entries = Array.isArray(timeline.entries) ? timeline.entries : []
  for (const entry of entries) {
    if (isPlainRecord(entry) && markHit(acc, entry.chapterNumber, impacted)) {
      acc.records += 1
      addHint(acc, `时间线 第${String(entry.chapterNumber)}章：${String(entry.event ?? "").slice(0, 24)}`)
    }
  }
  const anchors = isPlainRecord(timeline.calendar) && Array.isArray(timeline.calendar.anchors) ? timeline.calendar.anchors : []
  for (const anchor of anchors) {
    if (isPlainRecord(anchor) && markHit(acc, anchor.chapterNumber, impacted)) {
      acc.records += 1
      addHint(acc, `历法锚点 第${String(anchor.chapterNumber)}章`)
    }
  }
  return toStoreImpact("timeline.json", "timeline", "standalone", ".novel/timeline.json", acc)
}

function scanOutlineImpact(outlineModel: Record<string, unknown> | null | undefined, impacted: ReadonlySet<number>): StoreImpactItem {
  const acc = createAcc()
  if (!isPlainRecord(outlineModel)) {
    return toStoreImpact("outline-model.json", "outline", "missing", ".novel/outline-model.json", acc)
  }
  const volumes = Array.isArray(outlineModel.volumes) ? outlineModel.volumes : []
  for (const volume of volumes) {
    const chapters = isPlainRecord(volume) && Array.isArray(volume.chapters) ? volume.chapters : []
    for (const ch of chapters) {
      if (isPlainRecord(ch) && markHit(acc, ch.chapter, impacted)) {
        acc.records += 1
        const title = typeof ch.title === "string" && ch.title.trim() ? ch.title : `第${String(ch.chapter)}章`
        addHint(acc, `大纲 ${String(ch.id ?? "")} ${title}`.trim())
      }
    }
  }
  return toStoreImpact("outline-model.json", "outline", "standalone", ".novel/outline-model.json", acc)
}

function scanStatusImpact(status: Record<string, unknown> | null | undefined, impacted: ReadonlySet<number>): StoreImpactItem {
  const acc = createAcc()
  if (!isPlainRecord(status)) {
    return toStoreImpact("status.json", "status", "missing", ".novel/status.json", acc)
  }
  if (isPlainRecord(status.current_task) && markHit(acc, status.current_task.chapter_number, impacted)) {
    acc.records += 1
    addHint(acc, `current_task.chapter_number=${String(status.current_task.chapter_number)}`)
  }
  return toStoreImpact("status.json", "status", "standalone", ".novel/status.json", acc)
}

function scanSnapshotsImpact(snapshots: readonly SnapshotFileRef[] | undefined, impacted: ReadonlySet<number>): StoreImpactItem {
  const acc = createAcc()
  if (!snapshots || snapshots.length === 0) {
    return toStoreImpact("snapshots/*.snapshot.json", "snapshots", "missing", ".novel/snapshots", acc)
  }
  for (const snap of snapshots) {
    if (markHit(acc, snap.chapterNumber, impacted)) {
      acc.records += 1
      addHint(acc, snap.path)
    }
  }
  return toStoreImpact("snapshots/*.snapshot.json", "snapshots", "standalone", ".novel/snapshots", acc)
}

function scanChapterDocsImpact(documents: readonly ChapterTextDocument[] | undefined, impacted: ReadonlySet<number>): StoreImpactItem {
  const acc = createAcc()
  const chapterDocs = (documents ?? []).filter((doc) => doc.kind === "chapter")
  if (chapterDocs.length === 0) {
    return toStoreImpact("chapters/*.md", "chapters", "missing", "chapters", acc)
  }
  for (const doc of chapterDocs) {
    if (doc.chapterNumber !== undefined && markHit(acc, doc.chapterNumber, impacted)) {
      acc.records += 1
      addHint(acc, doc.path)
    }
  }
  return toStoreImpact("chapters/*.md", "chapters", "standalone", "chapters", acc)
}

function scanAuxiliaryStores(input: ChapterRefactorScanInput, impacted: ReadonlySet<number>): StoreImpactItem[] {
  return [
    scanTimelineImpact(input.timeline, impacted),
    scanOutlineImpact(input.outlineModel, impacted),
    scanStatusImpact(input.status, impacted),
    scanSnapshotsImpact(input.snapshots, impacted),
    scanChapterDocsImpact(input.documents, impacted),
  ]
}

/**
 * 扫描正文/大纲/设定 Markdown 中的中文数字与阿拉伯数字「第N章」交叉引用。
 */
export function scanChapterReferenceImpacts(
  documents: readonly ChapterTextDocument[],
  remapTable: ChapterRemapTable,
): ChapterReferenceMatch[] {
  const matches: ChapterReferenceMatch[] = []
  const impacted = collectImpactedChapterSet(remapTable)
  if (impacted.size === 0 || documents.length === 0) return matches

  for (const doc of documents) {
    const lines = doc.content.split(/\r?\n/)
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx] ?? ""
      if (!lineText.includes("第") || !lineText.includes("章")) continue
      CHAPTER_REF_CN_ARABIC_RE.lastIndex = 0
      let found: RegExpExecArray | null = CHAPTER_REF_CN_ARABIC_RE.exec(lineText)
      while (found !== null) {
        const chapterNum = parseChapterNumeralToken(found[1] ?? "")
        if (chapterNum !== null && impacted.has(chapterNum)) {
          const snippetStart = Math.max(0, found.index - 12)
          const snippetEnd = Math.min(lineText.length, found.index + found[0].length + 18)
          matches.push({
            path: doc.path,
            documentKind: doc.kind,
            line: idx + 1,
            rawText: found[0],
            referencedChapter: chapterNum,
            remappedChapter: remapTable.oldToNew[chapterNum] ?? chapterNum,
            snippet: lineText.slice(snippetStart, snippetEnd).trim(),
          })
        }
        found = CHAPTER_REF_CN_ARABIC_RE.exec(lineText)
      }
    }
  }
  return matches
}

function sumByDomain(storeImpacts: readonly StoreImpactItem[], domain: ImpactStoreDomain): number {
  return storeImpacts.filter((item) => item.domain === domain).reduce((sum, item) => sum + item.affectedRecordCount, 0)
}

function buildImpactSummary(
  storeImpacts: readonly StoreImpactItem[],
  crossReferences: readonly ChapterReferenceMatch[],
  remapTable: ChapterRemapTable,
): ChapterRefactorImpactSummary {
  const affectedChapterFiles = sumByDomain(storeImpacts, "chapters")
  const affectedSnapshots = sumByDomain(storeImpacts, "snapshots")
  const affectedForeshadowing = sumByDomain(storeImpacts, "plot")
  const affectedCharacterSlices = sumByDomain(storeImpacts, "characters")
  const affectedLedgerRecords = sumByDomain(storeImpacts, "ledgers")
  const affectedSummaryRecords = sumByDomain(storeImpacts, "summaries")
  const affectedTimelineEntries = sumByDomain(storeImpacts, "timeline")
  const affectedOutlineChapters = sumByDomain(storeImpacts, "outline")
  const affectedStatusRefs = sumByDomain(storeImpacts, "status")
  const totalImpactedStores = storeImpacts.filter((item) => item.affectedRecordCount > 0).length
  const totalImpactedFields = storeImpacts.reduce((sum, item) => sum + item.affectedFieldCount, 0)
  const score = affectedSnapshots + affectedForeshadowing + affectedCharacterSlices + crossReferences.length + remapTable.warnings.length * 5
  const riskLevel: "low" | "medium" | "high" = score >= 20 || remapTable.warnings.length > 0 ? "high" : score >= 6 ? "medium" : "low"

  return {
    affectedChapterFiles,
    affectedSnapshots,
    affectedForeshadowing,
    affectedCharacterSlices,
    affectedLedgerRecords,
    affectedSummaryRecords,
    affectedTimelineEntries,
    affectedOutlineChapters,
    affectedStatusRefs,
    affectedCrossReferences: crossReferences.length,
    totalImpactedStores,
    totalImpactedFields,
    riskLevel,
  }
}

/**
 * 格式化只读重构影响摘要文本（供弹窗复制与留档）。
 */
export function formatRefactorImpactSummary(
  plan: Pick<ChapterRefactorPlan, "remapTable" | "storeImpacts" | "crossReferences" | "summary">,
): string {
  const { remapTable, storeImpacts, crossReferences, summary } = plan
  const lines: string[] = [
    "[Niko Buddy 章号重构只读规划摘要 · 零写盘预览]",
    `操作类型：${remapTable.operation.kind} | 风险等级：${summary.riskLevel.toUpperCase()} | 变更章数：${remapTable.changedCount}`,
    `影响汇总：章节文件 ${summary.affectedChapterFiles} | 快照 ${summary.affectedSnapshots} | 伏笔/支线 ${summary.affectedForeshadowing} | 角色切片 ${summary.affectedCharacterSlices} | 账本 ${summary.affectedLedgerRecords} | 摘要 ${summary.affectedSummaryRecords} | 时间线 ${summary.affectedTimelineEntries} | 大纲 ${summary.affectedOutlineChapters} | 交叉引用 ${summary.affectedCrossReferences}`,
  ]
  if (remapTable.warnings.length > 0) {
    lines.push("规划告警：", ...remapTable.warnings.map((w) => `  - ${w}`))
  }
  const changed = remapTable.entries.filter((e) => e.action !== "keep")
  if (changed.length > 0) {
    lines.push(
      "章号映射表（仅变更项）：",
      ...changed.map((e) => `  - ${e.oldChapter === null ? "NEW" : `第${e.oldChapter}章`} -> ${e.newChapter === null ? "REMOVED" : `第${e.newChapter}章`} [${e.action}] ${e.note}`),
    )
  }
  const activeStores = storeImpacts.filter((item) => item.affectedRecordCount > 0)
  if (activeStores.length > 0) {
    lines.push(
      "受影响真源：",
      ...activeStores.map((s) => `  - ${s.sourceId} (${s.storageMode}): ${s.affectedRecordCount} 条记录 / ${s.affectedFieldCount} 处字段`),
    )
  }
  if (crossReferences.length > 0) {
    lines.push(
      `受影响「第N章」引用（前 20 条，共 ${crossReferences.length} 条）：`,
      ...crossReferences.slice(0, 20).map((r) => `  - ${r.path}:${r.line} ${r.rawText} -> 第${r.remappedChapter}章 | ${r.snippet}`),
    )
  }
  return lines.join("\n")
}

/**
 * 纯函数规划器：生成确定性 ChapterRemapTable 并汇总 4 域容器 + 旧结构 + 辅助真源 + 交叉引用影响矩阵。
 */
export function planChapterRefactor(
  input: ChapterRefactorScanInput,
  operation: ChapterRefactorOperation,
  options?: { readonly generatedAt?: string },
): ChapterRefactorPlan {
  const remapTable = buildChapterRemapTable(input.existingChapters, operation)
  const impacted = collectImpactedChapterSet(remapTable)
  const storeImpacts: StoreImpactItem[] = DOMAIN_SLICE_TABLE.map((meta) => {
    const resolved = resolveSlicePayload(input, meta)
    const acc = resolved.payload !== null ? scanSliceByKey(meta.sliceKey, resolved.payload, impacted) : createAcc()
    return toStoreImpact(`${meta.containerFile}#${meta.sliceKey}`, meta.domain, resolved.storageMode, resolved.filePath, acc)
  })
  storeImpacts.push(...scanAuxiliaryStores(input, impacted))

  const crossReferences = scanChapterReferenceImpacts(input.documents ?? [], remapTable)
  const summary = buildImpactSummary(storeImpacts, crossReferences, remapTable)
  const partialPlan = { remapTable, storeImpacts, crossReferences, summary }
  return {
    schemaVersion: 1,
    readonlyPreviewOnly: true,
    generatedAt: options?.generatedAt ?? new Date().toISOString(),
    ...partialPlan,
    textReport: formatRefactorImpactSummary(partialPlan),
  }
}

function isMissingFileError(err: unknown): boolean {
  const msg = toErrorMessage(err).toLowerCase()
  return (
    msg.includes("enoent") ||
    msg.includes("not found") ||
    msg.includes("does not exist") ||
    msg.includes("no such file") ||
    msg.includes("os error 2") ||
    msg.includes("os error 3")
  )
}

async function readJsonFileOrNull(filePath: string, onSkip: () => void): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath)
    if (!raw.trim()) return null
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
    return isPlainRecord(parsed) ? parsed : null
  } catch (err) {
    if (!isMissingFileError(err)) {
      onSkip()
      logger.warn("chapter-refactor-planner", "skip unreadable json file during readonly scan", {
        filePath,
        error: toErrorMessage(err),
      })
    }
    return null
  }
}

function inferChapterNumberFromName(name: string): number | undefined {
  const cnMatch = name.match(/第\s*([0-9０-９]{1,5}|[零〇一二两三四五六七八九十百千万亿]{1,12})\s*章/)
  if (cnMatch?.[1]) {
    const parsed = parseChapterNumeralToken(cnMatch[1])
    if (parsed !== null) return parsed
  }
  const chMatch = name.match(/(?:^|[^a-z])(?:ch|chapter)[-_ ]*0*(\d{1,5})(?:\D|$)/i)
  return chMatch?.[1] ? (toPositiveInt(chMatch[1]) ?? undefined) : undefined
}

function classifyMarkdownDocument(relPath: string): ChapterTextDocument["kind"] | null {
  const lower = relPath.toLowerCase()
  if (!lower.endsWith(".md")) return null
  if (lower.startsWith(".qm-drafts/") || lower.includes("/.qm-drafts/") || lower.includes("/drafts/")) return "draft"
  if (lower.includes("outline") || lower.includes("大纲")) return "outline"
  const base = lower.split("/").pop() ?? ""
  if (lower.includes("/chapters/") || lower.startsWith("chapters/") || inferChapterNumberFromName(base) !== undefined) {
    return "chapter"
  }
  return "wiki"
}

function collectMarkdownCandidates(nodes: readonly FileNode[], normalizedRoot: string) {
  const candidates: Array<{ fullPath: string; relPath: string; kind: ChapterTextDocument["kind"] }> = []
  const snapshots: SnapshotFileRef[] = []
  let truncated = false
  const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`
  const stack: FileNode[] = [...nodes].reverse()

  while (stack.length > 0) {
    const node = stack.pop()!
    const normPath = normalizePath(node.path)
    const relPath = normPath.startsWith(prefix) ? normPath.slice(prefix.length) : normPath
    const segments = relPath.toLowerCase().split("/").filter(Boolean)
    if (segments.length === 0 || segments.some((seg) => EXCLUDED_DIRS.has(seg))) continue
    if (node.is_dir) {
      const children = node.children ?? []
      for (let idx = children.length - 1; idx >= 0; idx -= 1) stack.push(children[idx]!)
      continue
    }
    if (relPath.toLowerCase().startsWith(".novel/snapshots/") && relPath.toLowerCase().endsWith(".snapshot.json")) {
      const snapMatch = (segments[segments.length - 1] ?? "").match(/^0*(\d+)\.snapshot\.json$/)
      const ch = snapMatch?.[1] ? toPositiveInt(snapMatch[1]) : null
      if (ch !== null) snapshots.push({ path: relPath, chapterNumber: ch })
      continue
    }
    if (segments[0] === ".novel") continue
    const docKind = classifyMarkdownDocument(relPath)
    if (!docKind) continue
    if (candidates.length >= MAX_SCAN_FILES) {
      truncated = true
      continue
    }
    candidates.push({ fullPath: normPath, relPath, kind: docKind })
  }
  return { candidates, snapshots, truncated }
}

async function readMarkdownDocuments(
  candidates: ReadonlyArray<{ fullPath: string; relPath: string; kind: ChapterTextDocument["kind"] }>,
  onSkip: () => void,
): Promise<ChapterTextDocument[]> {
  const results: Array<ChapterTextDocument | null> = new Array(candidates.length).fill(null)
  let cursor = 0
  async function worker(): Promise<void> {
    while (cursor < candidates.length) {
      const idx = cursor
      cursor += 1
      const item = candidates[idx]!
      try {
        const content = await readFile(item.fullPath)
        if (content.length > MAX_DOC_CHARS) {
          onSkip()
          continue
        }
        const parsedFm = parseFrontmatter(content)
        const fmCh = parsedFm.frontmatter
          ? (toPositiveInt(parsedFm.frontmatter.chapter_number) ?? undefined)
          : undefined
        const chapterNumber = item.kind === "chapter" ? (fmCh ?? inferChapterNumberFromName(item.relPath)) : undefined
        results[idx] = { path: item.relPath, kind: item.kind, ...(chapterNumber !== undefined ? { chapterNumber } : {}), content }
      } catch (err) {
        onSkip()
        logger.warn("chapter-refactor-planner", "skip unreadable markdown file during readonly scan", {
          path: item.fullPath,
          error: toErrorMessage(err),
        })
      }
    }
  }
  const workerCount = Math.min(READ_CONCURRENCY, Math.max(1, candidates.length))
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results.filter((doc): doc is ChapterTextDocument => doc !== null)
}

/**
 * 严格只读项目扫描加载器：采集 4 域容器、缺失分片回退的旧真源、时间线、大纲、状态、快照与 Markdown 文档。
 */
export async function loadProjectRefactorScanInput(projectPath: string): Promise<ProjectRefactorScanLoadResult> {
  const pp = normalizePath(projectPath.trim())
  let skippedFiles = 0
  const bumpSkipped = () => {
    skippedFiles += 1
  }
  const tree = await listDirectory(pp, { maxDepth: MAX_SCAN_DEPTH })
  const { candidates, snapshots, truncated } = collectMarkdownCandidates(tree, pp)
  const documents = await readMarkdownDocuments(candidates, bumpSkipped)

  const domainContainers: Partial<Record<RefactorDomainId, Record<string, unknown> | null>> = {}
  await Promise.all(
    (["characters", "plot", "ledgers", "summaries"] as const).map(async (domain) => {
      domainContainers[domain] = await readJsonFileOrNull(`${pp}/.novel/${DOMAIN_CONTAINER_FILES[domain]}`, bumpSkipped)
    }),
  )
  const legacyStores: Record<string, Record<string, unknown> | null> = {}
  await Promise.all(
    DOMAIN_SLICE_TABLE.map(async (meta) => {
      const container = domainContainers[meta.domain]
      if (isPlainRecord(container) && isPlainRecord(container[meta.sliceKey])) return
      legacyStores[meta.legacyFile] = await readJsonFileOrNull(`${pp}/.novel/${meta.legacyFile}`, bumpSkipped)
    }),
  )
  const [timeline, outlineModel, status] = await Promise.all([
    readJsonFileOrNull(`${pp}/.novel/timeline.json`, bumpSkipped),
    readJsonFileOrNull(`${pp}/.novel/outline-model.json`, bumpSkipped),
    readJsonFileOrNull(`${pp}/.novel/status.json`, bumpSkipped),
  ])

  const chapterNumbers = new Set<number>()
  for (const doc of documents) {
    if (doc.kind === "chapter" && doc.chapterNumber !== undefined) chapterNumbers.add(doc.chapterNumber)
  }
  for (const snap of snapshots) chapterNumbers.add(snap.chapterNumber)

  return {
    input: {
      projectPath: pp,
      existingChapters: [...chapterNumbers].sort((a, b) => a - b),
      documents,
      snapshots,
      domainContainers,
      legacyStores,
      timeline,
      outlineModel,
      status,
    },
    skippedFiles,
    truncated,
  }
}
