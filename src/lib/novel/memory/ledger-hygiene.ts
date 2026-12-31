// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * ledger-hygiene.ts — Issue #156.1 活体账本腐烂巡检、安全幂等修复与快照入库防毒门。
 *
 * 严格遵守单写者边界（NOVEL_JSON_WRITER_ALLOWLIST）：
 *   - 本模块绝不直接 `writeFileAtomic` 任何其他存储的 `.novel/*.json`；
 *   - 审计（`auditLedgerHygiene`）严格只读，零磁盘写入；
 *   - 修复（`repairLedgerHygiene`）默认 `dryRun: true`，所有落盘均委托各账本自身单写者 API。
 */

import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { listEntityFiles } from "../canon/entity-subdir-resolver"
import { loadCharacterStates } from "../character/character-state"
import type { ChapterSnapshot } from "../chapter/chapter-ingest-types"
import { listSnapshots, loadSnapshot } from "../chapter/chapter-ingest-snapshot-io"
import { isMissingFile } from "../chapter/chapter-ingest-utils"
import { parseChapterOrdinal } from "../chapter/chapter-typography"
import { readDraftChapterNumber } from "../chapter/draft-manager"
import {
  loadForeshadowingTracker,
  sanitizeForeshadowingItem,
  saveForeshadowingTracker,
  type Foreshadowing,
  type ForeshadowingStore,
} from "../planning/foreshadowing-tracker"
import { loadOutlineModel } from "../planning/outline-model-store"
import type { OutlineModel } from "../planning/outline-model"
import { listScopeFiles } from "../tools"
import { withProjectLock } from "../novel-locks"
import { withProjectionStoreWriteLock } from "../projection-status-ledger"
import { compactPromotionRecords, foldConflictsPath } from "./promotion-bridge"
import {
  loadResourceLedger,
  saveResourceLedger,
  type ResourceEntry,
  type ResourceLedgerStore,
} from "./resource-ledger"
import { mergeResourceEntriesByCanonicalKey, normalizeResourceCanonicalKey } from "./resource-ledger-slice"
import {
  LEGACY_WIKI_CHAPTERS_RE,
  validateChapterSnapshotSanity,
  type SnapshotSanityIssue,
  type SnapshotSanityIssueCode,
  type SnapshotSanityResult,
  type ValidateChapterSnapshotSanityOptions,
} from "./ledger-hygiene-snapshot-sanity"
import {
  compactSourceTaintLedger,
  loadSourceTaintLedger,
  propagateDeletedChapterSourceTaintInStore,
  rebindChapterSourceTaintInStore,
  sourceTaintLockKey,
  type SourceBoundChapterEntry,
  type SourceTaintLedger,
} from "./source-taint-tracker"

export type LedgerHygieneSeverity = "P0" | "P1" | "P2"
export type LedgerHygieneDomain = "source_taint" | "resource_ledger" | "foreshadowing" | "fold_conflicts" | "snapshot" | "promotions"

export interface LedgerHygieneFinding {
  domain: LedgerHygieneDomain; code: string; severity: LedgerHygieneSeverity; message: string
  chapterNumber?: number; subject?: string; repairable: boolean; suggestedAction?: string
}

export type LedgerHygieneRepairAction =
  | "rebind_taint_path" | "compact_taint_ledger" | "prune_orphan_taint"
  | "backfill_resource_audit_chapter" | "dedupe_resource_entries" | "normalize_resource_entry"
  | "fix_foreshadowing_invariants" | "align_foreshadowing_volume" | "reconcile_fold_conflicts"
  | "compact_promotions"

export interface LedgerHygieneRepairProposal {
  action: LedgerHygieneRepairAction; domain: LedgerHygieneDomain; summary: string
  affectedCount: number; safeAutoRepair: boolean
}

export interface LedgerHygieneAuditOptions {
  resourceStaleGapChapters?: number; foreshadowingStaleChapters?: number
  checkLatestSnapshotsCount?: number; allowUnverifiedDeaths?: boolean; deps?: Partial<LedgerHygieneDeps>
}

export interface LedgerHygieneDeps {
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  loadSourceTaint: typeof loadSourceTaintLedger; compactSourceTaint: typeof compactSourceTaintLedger
  compactPromotions: typeof compactPromotionRecords
  rebindSourceTaint: typeof rebindChapterSourceTaintInStore
  pruneDeletedSourceTaint: typeof propagateDeletedChapterSourceTaintInStore
  loadResources: typeof loadResourceLedger; saveResources: typeof saveResourceLedger
  loadForeshadowing: typeof loadForeshadowingTracker; saveForeshadowing: typeof saveForeshadowingTracker
  loadOutline: typeof loadOutlineModel; loadCharacters: typeof loadCharacterStates
  listEntities: typeof listEntityFiles; readRawFile: typeof readFile
  listCommittedSnapshots: typeof listSnapshots; loadCommittedSnapshot: typeof loadSnapshot
}

export interface LedgerHygieneAuditReport {
  projectPath: string; auditedAt: string; ok: boolean; latestChapter: number
  summary: { totalFindings: number; p0Count: number; p1Count: number; p2Count: number; repairableCount: number }
  domainStats: {
    sourceTaintEntries: number; sourceTaintDeadPaths: number; sourceTaintNeedsReview: number
    resourceEntries: number; resourceMissingAudit: number; resourceStaleAudit: number
    foreshadowingItems: number; foreshadowingMisalignedVolume: number
    foldConflictsTotal: number; foldConflictsMalformed: number; snapshotsChecked: number
  }
  findings: LedgerHygieneFinding[]; proposals: LedgerHygieneRepairProposal[]
}

export { validateChapterSnapshotSanity }
export type {
  SnapshotSanityIssue,
  SnapshotSanityIssueCode,
  SnapshotSanityResult,
  ValidateChapterSnapshotSanityOptions,
}

export interface LedgerHygieneRepairOptions {
  dryRun?: boolean; pruneOrphanTaints?: boolean; deps?: Partial<LedgerHygieneDeps>
}

export interface LedgerHygieneRepairActionResult {
  action: LedgerHygieneRepairAction; domain: LedgerHygieneDomain
  applied: boolean; affectedCount: number; detail: string
}

export interface LedgerHygieneRepairResult {
  projectPath: string; dryRun: boolean; repairedAt: string
  totalPlannedChanges: number; totalAppliedChanges: number
  actions: LedgerHygieneRepairActionResult[]; warnings: string[]
}

const DEFAULT_RESOURCE_STALE_GAP = 5
const DEFAULT_FORESHADOWING_STALE_GAP = 30

function buildDefaultDeps(overrides?: Partial<LedgerHygieneDeps>): LedgerHygieneDeps {
  return {
    listChapters: (pp) => listScopeFiles(pp, "chapters"),
    loadSourceTaint: loadSourceTaintLedger,
    compactSourceTaint: compactSourceTaintLedger,
    compactPromotions: compactPromotionRecords,
    rebindSourceTaint: rebindChapterSourceTaintInStore,
    pruneDeletedSourceTaint: propagateDeletedChapterSourceTaintInStore,
    loadResources: loadResourceLedger,
    saveResources: saveResourceLedger,
    loadForeshadowing: loadForeshadowingTracker,
    saveForeshadowing: saveForeshadowingTracker,
    loadOutline: loadOutlineModel,
    loadCharacters: loadCharacterStates,
    listEntities: listEntityFiles,
    readRawFile: readFile,
    listCommittedSnapshots: listSnapshots,
    loadCommittedSnapshot: loadSnapshot,
    ...overrides,
  }
}

function extractChapterNum(file: { name: string; path: string }): number | undefined {
  const stem = file.name.replace(/\.md$/i, "")
  const ordinal = parseChapterOrdinal(stem)
  if (ordinal !== null && Number.isInteger(ordinal) && ordinal >= 1) return ordinal
  return readDraftChapterNumber(file.name) ?? readDraftChapterNumber(file.path)
}

function buildFormalChapterMap(
  chapters: readonly { name: string; path: string }[],
): { byNumber: Map<number, string>; maxChapter: number; duplicates: Map<number, string[]> } {
  const byNumber = new Map<number, string>()
  const duplicates = new Map<number, string[]>()
  let maxChapter = 0
  for (const ch of chapters) {
    const num = extractChapterNum(ch)
    if (num === undefined) continue
    const normalized = normalizePath(ch.path)
    const existing = byNumber.get(num)
    if (existing !== undefined && existing.toLowerCase() !== normalized.toLowerCase()) {
      const paths = duplicates.get(num) ?? [existing]
      if (!paths.some((p) => p.toLowerCase() === normalized.toLowerCase())) {
        paths.push(normalized)
      }
      duplicates.set(num, paths)
    } else if (existing === undefined) {
      byNumber.set(num, normalized)
    }
    if (num > maxChapter) maxChapter = num
  }
  for (const dupNum of duplicates.keys()) {
    byNumber.delete(dupNum)
  }
  return { byNumber, maxChapter, duplicates }
}

function isStaleTaintPath(entryPath: string, formalPath: string | undefined): boolean {
  if (!entryPath) return false
  if (formalPath) return entryPath.toLowerCase() !== formalPath.toLowerCase()
  return LEGACY_WIKI_CHAPTERS_RE.test(entryPath)
}

function auditSourceTaintLedger(
  ledger: SourceTaintLedger,
  formalByNumber: ReadonlyMap<number, string>,
  duplicateChapters: ReadonlyMap<number, string[]>,
  findings: LedgerHygieneFinding[],
  proposals: LedgerHygieneRepairProposal[],
): { total: number; deadPaths: number; needsReview: number } {
  const entries = Object.values(ledger.entries)
  let deadPaths = 0
  let needsReview = 0
  let orphanCount = 0
  let legacyBloatCount = 0
  const hasAnyFormalChapters = formalByNumber.size > 0 || duplicateChapters.size > 0

  for (const entry of entries) {
    const isDuplicateChapter = duplicateChapters.has(entry.chapterNumber)
    const formalPath = formalByNumber.get(entry.chapterNumber)
    const entryPath = entry.path ? normalizePath(entry.path) : ""
    if (entry.needs_review) {
      needsReview += 1
      findings.push({
        domain: "source_taint", code: "TAINT_UNRESOLVED_REVIEW", severity: "P1",
        chapterNumber: entry.chapterNumber, repairable: false,
        message: `第 ${entry.chapterNumber} 章存在未销账的正史污点标记（needs_review=true，脏源 ${entry.dirtySources.length} 项）`,
      })
    }
    if (!isDuplicateChapter && hasAnyFormalChapters && !formalPath) {
      orphanCount += 1
      findings.push({
        domain: "source_taint", code: "TAINT_ORPHAN_CHAPTER", severity: "P1",
        chapterNumber: entry.chapterNumber, repairable: true, suggestedAction: "prune_orphan_taint",
        message: `污点台账第 ${entry.chapterNumber} 章在正式章节目录中不存在（孤儿条目）`,
      })
    } else if (!isDuplicateChapter && isStaleTaintPath(entryPath, formalPath)) {
      deadPaths += 1
      findings.push({
        domain: "source_taint", code: "TAINT_DEAD_OR_LEGACY_PATH", severity: "P1",
        chapterNumber: entry.chapterNumber, repairable: Boolean(formalPath),
        suggestedAction: formalPath ? "rebind_taint_path" : undefined,
        message: `第 ${entry.chapterNumber} 章污点路径陈旧/错位（当前=${entryPath}${formalPath ? `，实际=${formalPath}` : ""}）`,
      })
    }
    const hasBloat = Boolean(entry.summary) || entry.sourceRefs.some((r) => Boolean(r.label))
    if (hasBloat) legacyBloatCount += 1
  }

  if (deadPaths > 0 && formalByNumber.size > 0) proposals.push({ action: "rebind_taint_path", domain: "source_taint", affectedCount: deadPaths, safeAutoRepair: true, summary: `将 ${deadPaths} 条陈旧/错位污点路径重绑至当前正式章节路径` })
  if (legacyBloatCount > 0) {
    findings.push({ domain: "source_taint", code: "TAINT_LEGACY_TEXT_BLOAT", severity: "P2", repairable: true, suggestedAction: "compact_taint_ledger", message: `${legacyBloatCount} 条污点条目仍保留全量 summary/label 文本，可安全压缩为短哈希` })
    proposals.push({ action: "compact_taint_ledger", domain: "source_taint", affectedCount: legacyBloatCount, safeAutoRepair: true, summary: `压缩 ${legacyBloatCount} 条污点条目的遗留全文冗余字段` })
  }
  if (orphanCount > 0) proposals.push({ action: "prune_orphan_taint", domain: "source_taint", affectedCount: orphanCount, safeAutoRepair: false, summary: `检测到 ${orphanCount} 条指向已删章节的孤儿污点条目（需显式开启 pruneOrphanTaints）` })
  return { total: entries.length, deadPaths, needsReview }
}

function inspectSingleResourceEntry(
  entry: ResourceEntry,
  latestChapter: number,
  staleGap: number,
  findings: LedgerHygieneFinding[],
): { missingAudit: boolean; staleAudit: boolean; repairableCorrupt: boolean } {
  let missingAudit = false
  let staleAudit = false
  let repairableCorrupt = false
  const label = entry.item?.trim() || "(unnamed)"

  if (!entry.item?.trim()) {
    findings.push({
      domain: "resource_ledger", code: "RESOURCE_EMPTY_ITEM_NAME", severity: "P0",
      message: "资源账本存在空物品名条目", repairable: false,
    })
  }
  if (entry.currentBalance !== undefined && (!Number.isFinite(entry.currentBalance) || entry.currentBalance < 0)) {
    const isNan = !Number.isFinite(entry.currentBalance)
    if (isNan) repairableCorrupt = true
    findings.push({
      domain: "resource_ledger", code: isNan ? "RESOURCE_NAN_BALANCE" : "RESOURCE_NEGATIVE_BALANCE",
      severity: "P0", subject: label, repairable: isNan,
      suggestedAction: isNan ? "normalize_resource_entry" : undefined,
      message: `资源「${label}」结余异常（currentBalance=${String(entry.currentBalance)}）`,
    })
  }
  if (!Number.isInteger(entry.acquiredChapter) || entry.acquiredChapter < 1) {
    repairableCorrupt = true
    findings.push({
      domain: "resource_ledger", code: "RESOURCE_INVALID_ACQUIRED_CHAPTER", severity: "P1",
      subject: label, repairable: true, suggestedAction: "normalize_resource_entry",
      message: `资源「${label}」获取章号非法（acquiredChapter=${String(entry.acquiredChapter)}）`,
    })
  }
  if (entry.lastAuditedChapter === undefined || !Number.isInteger(entry.lastAuditedChapter) || entry.lastAuditedChapter < 1) {
    missingAudit = true
    findings.push({
      domain: "resource_ledger", code: "RESOURCE_MISSING_AUDIT_CHAPTER", severity: "P1",
      subject: label, repairable: true, suggestedAction: "backfill_resource_audit_chapter",
      message: `资源「${label}」缺少 lastAuditedChapter 对账水印`,
    })
  } else if (latestChapter > 0 && latestChapter - entry.lastAuditedChapter > staleGap) {
    staleAudit = true
    findings.push({
      domain: "resource_ledger", code: "RESOURCE_STALE_AUDIT_CHAPTER", severity: "P1",
      subject: label, chapterNumber: entry.lastAuditedChapter, repairable: false,
      message: `资源「${label}」对账滞后（lastAuditedChapter=${entry.lastAuditedChapter}，最新章=${latestChapter}）`,
    })
  }
  return { missingAudit, staleAudit, repairableCorrupt }
}

function auditResourceLedger(
  store: ResourceLedgerStore,
  latestChapter: number,
  staleGap: number,
  findings: LedgerHygieneFinding[],
  proposals: LedgerHygieneRepairProposal[],
): { total: number; missingAudit: number; staleAudit: number } {
  let missingAudit = 0
  let staleAudit = 0
  let repairableCorruptCount = 0
  const seenKeys = new Map<string, number>()

  for (const entry of store.entries) {
    const res = inspectSingleResourceEntry(entry, latestChapter, staleGap, findings)
    if (res.missingAudit) missingAudit += 1
    if (res.staleAudit) staleAudit += 1
    if (res.repairableCorrupt) repairableCorruptCount += 1
    const key = normalizeResourceCanonicalKey(entry.item || "", entry.canonicalKey)
    if (key) seenKeys.set(key, (seenKeys.get(key) ?? 0) + 1)
  }

  let duplicateCount = 0
  for (const [key, count] of seenKeys) {
    if (count <= 1) continue
    duplicateCount += count - 1
    findings.push({
      domain: "resource_ledger", code: "RESOURCE_DUPLICATE_CANONICAL_KEY", severity: "P1",
      subject: key, repairable: true, suggestedAction: "dedupe_resource_entries",
      message: `资源账本存在 ${count} 条重复主键「${key}」`,
    })
  }
  if (missingAudit > 0) proposals.push({ action: "backfill_resource_audit_chapter", domain: "resource_ledger", affectedCount: missingAudit, safeAutoRepair: true, summary: `为 ${missingAudit} 条缺失水印的资源条目回填 lastAuditedChapter` })
  if (duplicateCount > 0) proposals.push({ action: "dedupe_resource_entries", domain: "resource_ledger", affectedCount: duplicateCount, safeAutoRepair: true, summary: `按 canonicalKey 归并 ${duplicateCount} 条重复资源条目` })
  if (repairableCorruptCount > 0) proposals.push({ action: "normalize_resource_entry", domain: "resource_ledger", affectedCount: repairableCorruptCount, safeAutoRepair: true, summary: `规范化 ${repairableCorruptCount} 条异常资源条目字段（非有限结余/非法章号）` })
  return { total: store.entries.length, missingAudit, staleAudit }
}

function buildOutlineVolumeRanges(model: OutlineModel | null): Map<number, [number, number]> {
  const ranges = new Map<number, [number, number]>()
  for (const vol of model?.volumes ?? []) {
    if (!Array.isArray(vol.chapters) || vol.chapters.length === 0) continue
    let minCh = Number.POSITIVE_INFINITY
    let maxCh = 0
    for (const ch of vol.chapters) {
      if (!Number.isInteger(ch.chapter) || ch.chapter < 1) continue
      if (ch.chapter < minCh) minCh = ch.chapter
      if (ch.chapter > maxCh) maxCh = ch.chapter
    }
    if (maxCh >= minCh && Number.isFinite(minCh)) ranges.set(vol.number, [minCh, maxCh])
  }
  return ranges
}

function findMatchingVolumeForRange(
  range: [number, number],
  volumeRanges: ReadonlyMap<number, [number, number]>,
): number | undefined {
  let bestVolume: number | undefined
  let bestOverlap = 0
  for (const [volNum, [vMin, vMax]] of volumeRanges) {
    const overlap = Math.min(range[1], vMax) - Math.max(range[0], vMin) + 1
    if (overlap > bestOverlap) {
      bestOverlap = overlap
      bestVolume = volNum
    }
  }
  return bestVolume
}

function checkForeshadowingInvariants(
  item: Foreshadowing,
  label: string,
  findings: LedgerHygieneFinding[],
): boolean {
  let repairableBroken = false
  if (item.status === "resolved" && item.resolvedChapter === undefined) {
    findings.push({
      domain: "foreshadowing", code: "FORESHADOWING_RESOLVED_MISSING_CHAPTER", severity: "P1",
      subject: label, repairable: false,
      message: `已回收伏笔「${label}」缺少 resolvedChapter（需人工核对实际回收章号，禁止自动伪造）`,
    })
  }
  const isActive = item.status === "planted" || item.status === "advanced"
  if (isActive && item.resolvedChapter !== undefined) {
    repairableBroken = true
    findings.push({
      domain: "foreshadowing", code: "FORESHADOWING_ACTIVE_HAS_RESOLVED_CHAPTER", severity: "P1",
      subject: label, repairable: true, suggestedAction: "fix_foreshadowing_invariants",
      message: `活跃伏笔「${label}」(${item.status}) 残留 resolvedChapter=${item.resolvedChapter}`,
    })
  }
  if (item.resolvedChapter !== undefined && item.resolvedChapter < item.plantedChapter) {
    repairableBroken = true
    findings.push({
      domain: "foreshadowing", code: "FORESHADOWING_RESOLVED_BEFORE_PLANTED", severity: "P0",
      subject: label, repairable: true, suggestedAction: "fix_foreshadowing_invariants",
      message: `伏笔「${label}」回收章(${item.resolvedChapter}) 早于埋设章(${item.plantedChapter})`,
    })
  }
  if (item.advancedChapters.some((ch) => ch < item.plantedChapter)) {
    repairableBroken = true
    findings.push({
      domain: "foreshadowing", code: "FORESHADOWING_ADVANCED_BEFORE_PLANTED", severity: "P1",
      subject: label, repairable: true, suggestedAction: "fix_foreshadowing_invariants",
      message: `伏笔「${label}」推进章号早于埋设章(${item.plantedChapter})`,
    })
  }
  return repairableBroken
}

function checkForeshadowingVolumeAndOverdue(
  item: Foreshadowing,
  label: string,
  latestChapter: number,
  staleGap: number,
  volumeRanges: ReadonlyMap<number, [number, number]>,
  findings: LedgerHygieneFinding[],
): boolean {
  let volumeMisaligned = false
  if (item.targetVolume !== undefined && item.targetPayoffRange) {
    const volRange = volumeRanges.get(item.targetVolume)
    const [pMin, pMax] = item.targetPayoffRange
    if (volRange && (pMax < volRange[0] || pMin > volRange[1])) {
      volumeMisaligned = true
      findings.push({
        domain: "foreshadowing", code: "FORESHADOWING_CROSS_VOLUME_MISALIGNMENT", severity: "P1",
        subject: label, suggestedAction: "align_foreshadowing_volume",
        repairable: findMatchingVolumeForRange(item.targetPayoffRange, volumeRanges) !== undefined,
        message: `伏笔「${label}」跨卷错位：targetVolume=${item.targetVolume}（第 ${volRange[0]}-${volRange[1]} 章）与 targetPayoffRange=[${pMin}, ${pMax}] 无交集`,
      })
    }
  }
  if (item.status !== "planted" && item.status !== "advanced") return volumeMisaligned

  const lastTouch = Math.max(item.plantedChapter, ...item.advancedChapters)
  if (item.targetPayoffRange && latestChapter > item.targetPayoffRange[1]) {
    findings.push({
      domain: "foreshadowing", code: "FORESHADOWING_OVERDUE_PAYOFF", severity: "P1",
      subject: label, chapterNumber: item.targetPayoffRange[1], repairable: false,
      message: `活跃伏笔「${label}」已逾期未回收（窗口上限第 ${item.targetPayoffRange[1]} 章，当前第 ${latestChapter} 章）`,
    })
  } else if (latestChapter > 0 && latestChapter - lastTouch >= staleGap) {
    findings.push({
      domain: "foreshadowing", code: "FORESHADOWING_STALE_THREAD", severity: "P2",
      subject: label, chapterNumber: lastTouch, repairable: false,
      message: `活跃伏笔「${label}」已连续 ${latestChapter - lastTouch} 章未推进`,
    })
  }
  return volumeMisaligned
}

function auditForeshadowingStore(
  store: ForeshadowingStore,
  latestChapter: number,
  staleGap: number,
  volumeRanges: ReadonlyMap<number, [number, number]>,
  findings: LedgerHygieneFinding[],
  proposals: LedgerHygieneRepairProposal[],
): { total: number; misaligned: number } {
  let brokenCount = 0
  let misaligned = 0
  for (const item of store.items) {
    const label = item.name?.trim() || item.id
    if (checkForeshadowingInvariants(item, label, findings)) brokenCount += 1
    if (checkForeshadowingVolumeAndOverdue(item, label, latestChapter, staleGap, volumeRanges, findings)) {
      misaligned += 1
    }
  }
  if (brokenCount > 0) proposals.push({ action: "fix_foreshadowing_invariants", domain: "foreshadowing", affectedCount: brokenCount, safeAutoRepair: true, summary: `修复 ${brokenCount} 条伏笔状态/章号不变量异常` })
  if (misaligned > 0) proposals.push({ action: "align_foreshadowing_volume", domain: "foreshadowing", affectedCount: misaligned, safeAutoRepair: true, summary: `对齐 ${misaligned} 条跨卷错位伏笔的 targetVolume 与大纲卷区间` })
  return { total: store.items.length, misaligned }
}

async function auditFoldConflicts(
  projectPath: string,
  deps: LedgerHygieneDeps,
  findings: LedgerHygieneFinding[],
  proposals: LedgerHygieneRepairProposal[],
): Promise<{ total: number; malformed: number }> {
  const path = foldConflictsPath(projectPath)
  let raw = ""
  try {
    raw = await deps.readRawFile(path)
  } catch (err) {
    if (await isMissingFile(path, err)) return { total: 0, malformed: 0 }
    logger.warn("ledger-hygiene", "failed to read fold-conflicts.jsonl", { path, error: toErrorMessage(err) })
    findings.push({
      domain: "fold_conflicts", code: "FOLD_CONFLICTS_UNREADABLE", severity: "P1",
      message: `无法读取 fold-conflicts.jsonl：${toErrorMessage(err)}`, repairable: false,
    })
    return { total: 0, malformed: 0 }
  }

  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  let total = 0
  let malformed = 0
  let unresolvedPreWrite = 0
  const seenSig = new Set<string>()
  let duplicateCount = 0

  for (const line of lines) {
    try {
      const rec = JSON.parse(line) as Record<string, unknown>
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
        malformed += 1
        continue
      }
      total += 1
      if (rec.source === "pre-write-gate" || rec.resolution === "actual-first") unresolvedPreWrite += 1
      const sig = `${String(rec.source ?? "")}|${String(rec.chapter ?? "")}|${String(rec.subject ?? "")}|${String(rec.actualSide ?? "")}`
      if (seenSig.has(sig)) duplicateCount += 1
      else seenSig.add(sig)
    } catch (err) {
      malformed += 1
      logger.warn("ledger-hygiene", "malformed fold-conflicts.jsonl line", { error: toErrorMessage(err) })
    }
  }

  if (malformed > 0) findings.push({ domain: "fold_conflicts", code: "FOLD_CONFLICTS_MALFORMED_LINES", severity: "P1", message: `fold-conflicts.jsonl 含 ${malformed} 行损坏 JSON`, repairable: false })
  if (unresolvedPreWrite > 0) {
    findings.push({ domain: "fold_conflicts", code: "FOLD_CONFLICTS_UNRECONCILED", severity: unresolvedPreWrite >= 10 ? "P1" : "P2", repairable: false, suggestedAction: "reconcile_fold_conflicts", message: `fold-conflicts.jsonl 存在 ${unresolvedPreWrite} 条长期挂账冲突（其中重复 ${duplicateCount} 条），尚未复核销账` })
    proposals.push({ action: "reconcile_fold_conflicts", domain: "fold_conflicts", affectedCount: unresolvedPreWrite, safeAutoRepair: false, summary: `人工/审校复核 ${unresolvedPreWrite} 条 fold-conflicts 挂账冲突（去重后 ${seenSig.size} 条）` })
  }
  return { total, malformed }
}

async function auditRecentSnapshots(
  projectPath: string,
  count: number | undefined,
  allowUnverifiedDeaths: boolean,
  deps: LedgerHygieneDeps,
  findings: LedgerHygieneFinding[],
): Promise<number> {
  if (count !== undefined && count <= 0) return 0
  let chapterNums: number[] = []
  try {
    chapterNums = await deps.listCommittedSnapshots(projectPath)
  } catch (err) {
    logger.warn("ledger-hygiene", "listSnapshots failed during hygiene audit", { error: toErrorMessage(err) })
    return 0
  }
  const sorted = [...chapterNums].sort((a, b) => b - a)
  const targetChapters = count !== undefined ? sorted.slice(0, count) : sorted
  let checked = 0
  for (const chapterNumber of targetChapters) {
    try {
      const snap = await deps.loadCommittedSnapshot(projectPath, chapterNumber)
      if (!snap) continue
      checked += 1
      const sanity = validateChapterSnapshotSanity(snap as ChapterSnapshot, {
        expectedChapterNumber: chapterNumber,
        allowUnverifiedDeaths,
      })
      for (const issue of sanity.blockingIssues) {
        findings.push({
          domain: "snapshot", code: `SNAPSHOT_${issue.code}`, severity: "P0",
          chapterNumber, subject: issue.entity, repairable: false,
          message: `已提交快照第 ${chapterNumber} 章异常：${issue.message}`,
        })
      }
    } catch (err) {
      logger.warn("ledger-hygiene", "loadSnapshot failed during hygiene audit", {
        chapterNumber, error: toErrorMessage(err),
      })
    }
  }
  return checked
}

/**
 * 活体账本腐烂只读巡检（零磁盘写入）：
 * 联合扫描 source-taint、resource-ledger、foreshadowing-tracker、fold-conflicts 与最新已提交快照。
 */
export async function auditLedgerHygiene(
  projectPath: string,
  options: LedgerHygieneAuditOptions = {},
): Promise<LedgerHygieneAuditReport> {
  const pp = normalizePath(projectPath)
  const deps = buildDefaultDeps(options.deps)
  const findings: LedgerHygieneFinding[] = []
  const proposals: LedgerHygieneRepairProposal[] = []

  const [chapters, taintLedger, resourceStore, foreshadowStore, outlineLoaded] = await Promise.all([
    deps.listChapters(pp).catch((err) => {
      logger.warn("ledger-hygiene", "listChapters failed during hygiene audit", { error: toErrorMessage(err) })
      return []
    }),
    deps.loadSourceTaint(pp),
    deps.loadResources(pp),
    deps.loadForeshadowing(pp),
    deps.loadOutline(pp).catch((err) => {
      logger.warn("ledger-hygiene", "loadOutlineModel failed during hygiene audit", { error: toErrorMessage(err) })
      return null
    }),
  ])

  const { byNumber: formalByNumber, maxChapter: latestChapter, duplicates: duplicateChapters } = buildFormalChapterMap(chapters)
  for (const [dupChapter, paths] of duplicateChapters) {
    findings.push({
      domain: "snapshot",
      code: "DUPLICATE_CHAPTER_NUMBER_FILES",
      severity: "P0",
      chapterNumber: dupChapter,
      repairable: false,
      message: `检测到第 ${dupChapter} 章存在 ${paths.length} 个重复正式章节文件（${paths.join(" / ")}），拒绝静默覆盖，请人工消歧`,
    })
  }
  const volumeRanges = buildOutlineVolumeRanges(outlineLoaded?.model ?? null)

  const taintStats = auditSourceTaintLedger(taintLedger, formalByNumber, duplicateChapters, findings, proposals)
  const resourceStats = auditResourceLedger(
    resourceStore, latestChapter, options.resourceStaleGapChapters ?? DEFAULT_RESOURCE_STALE_GAP, findings, proposals,
  )
  const foreshadowStats = auditForeshadowingStore(
    foreshadowStore, latestChapter, options.foreshadowingStaleChapters ?? DEFAULT_FORESHADOWING_STALE_GAP,
    volumeRanges, findings, proposals,
  )
  const foldStats = await auditFoldConflicts(pp, deps, findings, proposals)
  const snapshotsChecked = await auditRecentSnapshots(
    pp, options.checkLatestSnapshotsCount, options.allowUnverifiedDeaths === true, deps, findings,
  )

  const p0Count = findings.filter((f) => f.severity === "P0").length
  const p1Count = findings.filter((f) => f.severity === "P1").length
  const p2Count = findings.filter((f) => f.severity === "P2").length
  const repairableCount = findings.filter((f) => f.repairable).length

  return {
    projectPath: pp, auditedAt: new Date().toISOString(), ok: p0Count === 0 && p1Count === 0, latestChapter,
    summary: { totalFindings: findings.length, p0Count, p1Count, p2Count, repairableCount },
    domainStats: {
      sourceTaintEntries: taintStats.total, sourceTaintDeadPaths: taintStats.deadPaths, sourceTaintNeedsReview: taintStats.needsReview,
      resourceEntries: resourceStats.total, resourceMissingAudit: resourceStats.missingAudit, resourceStaleAudit: resourceStats.staleAudit,
      foreshadowingItems: foreshadowStats.total, foreshadowingMisalignedVolume: foreshadowStats.misaligned,
      foldConflictsTotal: foldStats.total, foldConflictsMalformed: foldStats.malformed, snapshotsChecked,
    },
    findings, proposals,
  }
}

function partitionSourceTaintRepairTargets(
  taintLedger: SourceTaintLedger,
  formalByNumber: ReadonlyMap<number, string>,
  duplicateChapters: ReadonlyMap<number, string[]>,
): { rebindTargets: Array<{ entry: SourceBoundChapterEntry; targetPath: string }>; orphanChapters: number[] } {
  const rebindTargets: Array<{ entry: SourceBoundChapterEntry; targetPath: string }> = []
  const orphanChapters: number[] = []
  const hasAnyFormalChapters = formalByNumber.size > 0 || duplicateChapters.size > 0
  for (const entry of Object.values(taintLedger.entries)) {
    if (duplicateChapters.has(entry.chapterNumber)) continue
    const formalPath = formalByNumber.get(entry.chapterNumber)
    if (formalPath) {
      const current = entry.path ? normalizePath(entry.path) : ""
      if (!current || current.toLowerCase() !== formalPath.toLowerCase()) {
        rebindTargets.push({ entry, targetPath: formalPath })
      }
    } else if (hasAnyFormalChapters) {
      orphanChapters.push(entry.chapterNumber)
    }
  }
  return { rebindTargets, orphanChapters }
}

async function applySourceTaintRebinds(
  projectPath: string,
  targets: readonly { entry: SourceBoundChapterEntry; targetPath: string }[],
  dryRun: boolean,
  deps: LedgerHygieneDeps,
): Promise<LedgerHygieneRepairActionResult | null> {
  if (targets.length === 0) return null
  let appliedCount = 0
  if (!dryRun) {
    for (const { entry, targetPath } of targets) {
      const ok = await deps.rebindSourceTaint(projectPath, {
        chapterNumber: entry.chapterNumber,
        oldPath: entry.path,
        newPath: targetPath,
        updatedAt: new Date().toISOString(),
      })
      if (ok) appliedCount += 1
    }
  }
  return {
    action: "rebind_taint_path", domain: "source_taint",
    applied: !dryRun && appliedCount > 0,
    affectedCount: dryRun ? targets.length : appliedCount,
    detail: `重绑 ${targets.length} 条污点路径至当前正式章目录`,
  }
}

async function applySourceTaintOrphanPrune(
  projectPath: string,
  orphanChapters: readonly number[],
  dryRun: boolean,
  deps: LedgerHygieneDeps,
): Promise<LedgerHygieneRepairActionResult | null> {
  if (orphanChapters.length === 0) return null
  let pruned = 0
  if (!dryRun) {
    for (const ch of orphanChapters) {
      if (await deps.pruneDeletedSourceTaint(projectPath, ch, [], new Date().toISOString())) pruned += 1
    }
  }
  return {
    action: "prune_orphan_taint", domain: "source_taint",
    applied: !dryRun && pruned > 0,
    affectedCount: dryRun ? orphanChapters.length : pruned,
    detail: `清理 ${orphanChapters.length} 条孤儿章节污点条目`,
  }
}

async function repairSourceTaintEntries(
  projectPath: string,
  taintLedger: SourceTaintLedger,
  formalByNumber: ReadonlyMap<number, string>,
  duplicateChapters: ReadonlyMap<number, string[]>,
  dryRun: boolean,
  pruneOrphans: boolean,
  deps: LedgerHygieneDeps,
  actions: LedgerHygieneRepairActionResult[],
): Promise<void> {
  const { rebindTargets, orphanChapters } = partitionSourceTaintRepairTargets(
    taintLedger,
    formalByNumber,
    duplicateChapters,
  )
  const rebindAction = await applySourceTaintRebinds(projectPath, rebindTargets, dryRun, deps)
  if (rebindAction) actions.push(rebindAction)

  const compactRes = await deps.compactSourceTaint(projectPath, { dryRun })
  if (compactRes.compacted) {
    actions.push({
      action: "compact_taint_ledger", domain: "source_taint", applied: !dryRun,
      affectedCount: compactRes.summariesStripped + compactRes.labelsStripped,
      detail: `压缩污点台账冗余字段（bytes ${compactRes.bytesBefore} -> ${compactRes.bytesAfter}）`,
    })
  }
  if (pruneOrphans) {
    const pruneAction = await applySourceTaintOrphanPrune(projectPath, orphanChapters, dryRun, deps)
    if (pruneAction) actions.push(pruneAction)
  }
}

async function repairResourceLedgerStore(
  projectPath: string,
  store: ResourceLedgerStore,
  dryRun: boolean,
  deps: LedgerHygieneDeps,
  actions: LedgerHygieneRepairActionResult[],
): Promise<void> {
  let normalizedCount = 0
  let backfilledAudit = 0
  const cleanedEntries: ResourceEntry[] = store.entries.map((entry) => {
    const next: ResourceEntry = { ...entry, transferHistory: [...entry.transferHistory] }
    if (!Number.isInteger(next.acquiredChapter) || next.acquiredChapter < 1) {
      next.acquiredChapter = 1
      normalizedCount += 1
    }
    if (next.currentBalance !== undefined && !Number.isFinite(next.currentBalance)) {
      delete next.currentBalance
      normalizedCount += 1
    }
    if (next.lastAuditedChapter === undefined || !Number.isInteger(next.lastAuditedChapter) || next.lastAuditedChapter < 1) {
      let inferred = next.acquiredChapter
      for (const tr of next.transferHistory) {
        if (Number.isInteger(tr.fromChapter) && tr.fromChapter > inferred) inferred = tr.fromChapter
      }
      next.lastAuditedChapter = inferred
      backfilledAudit += 1
    }
    return next
  })

  const { entries: mergedEntries, mergedCount } = mergeResourceEntriesByCanonicalKey(cleanedEntries)
  if (normalizedCount === 0 && backfilledAudit === 0 && mergedCount === 0) return

  if (!dryRun) await deps.saveResources(projectPath, { entries: mergedEntries, lastUpdated: new Date().toISOString() })
  if (backfilledAudit > 0) actions.push({ action: "backfill_resource_audit_chapter", domain: "resource_ledger", applied: !dryRun, affectedCount: backfilledAudit, detail: `为 ${backfilledAudit} 条资源回填 lastAuditedChapter` })
  if (mergedCount > 0) actions.push({ action: "dedupe_resource_entries", domain: "resource_ledger", applied: !dryRun, affectedCount: mergedCount, detail: `归并 ${mergedCount} 条重复 canonicalKey 资源条目` })
  if (normalizedCount > 0) actions.push({ action: "normalize_resource_entry", domain: "resource_ledger", applied: !dryRun, affectedCount: normalizedCount, detail: `规范化 ${normalizedCount} 处非法资源字段` })
}

function repairSingleForeshadowingItem(
  raw: Foreshadowing,
  volumeRanges: ReadonlyMap<number, [number, number]>,
): { item: Foreshadowing; invariantFixed: boolean; volumeAligned: boolean; missingResolvedChapterWarning?: string } {
  const item = sanitizeForeshadowingItem(raw)
  let invariantFixed = false
  let volumeAligned = false
  let missingResolvedChapterWarning: string | undefined

  const filteredAdv = item.advancedChapters.filter((ch) => ch >= item.plantedChapter)
  if (filteredAdv.length !== item.advancedChapters.length) {
    item.advancedChapters = filteredAdv
    invariantFixed = true
  }
  if ((item.status === "planted" || item.status === "advanced") && item.resolvedChapter !== undefined) {
    delete item.resolvedChapter
    invariantFixed = true
  } else if (item.status === "resolved") {
    if (item.resolvedChapter === undefined) {
      const label = item.name?.trim() || item.id
      missingResolvedChapterWarning = `已结案伏笔「${label}」缺少 resolvedChapter，已跳过自动补写（不伪造 max(planted, ...advanced)，请人工核对实际回收章号）`
    } else if (item.resolvedChapter < item.plantedChapter) {
      const floor = Math.max(item.plantedChapter, ...item.advancedChapters)
      item.resolvedChapter = floor
      invariantFixed = true
    }
  }
  if (item.targetVolume !== undefined && item.targetPayoffRange && volumeRanges.size > 0) {
    const curRange = volumeRanges.get(item.targetVolume)
    const [pMin, pMax] = item.targetPayoffRange
    if (curRange && (pMax < curRange[0] || pMin > curRange[1])) {
      const matchedVol = findMatchingVolumeForRange(item.targetPayoffRange, volumeRanges)
      if (matchedVol !== undefined && matchedVol !== item.targetVolume) {
        item.targetVolume = matchedVol
        volumeAligned = true
      }
    }
  }
  return { item, invariantFixed, volumeAligned, ...(missingResolvedChapterWarning ? { missingResolvedChapterWarning } : {}) }
}

async function repairForeshadowingStore(
  projectPath: string,
  store: ForeshadowingStore,
  volumeRanges: ReadonlyMap<number, [number, number]>,
  dryRun: boolean,
  deps: LedgerHygieneDeps,
  actions: LedgerHygieneRepairActionResult[],
  warnings: string[],
): Promise<void> {
  let fixedInvariants = 0
  let alignedVolumes = 0
  const nextItems = store.items.map((raw) => {
    const res = repairSingleForeshadowingItem(raw, volumeRanges)
    if (res.invariantFixed) fixedInvariants += 1
    if (res.volumeAligned) alignedVolumes += 1
    if (res.missingResolvedChapterWarning) warnings.push(res.missingResolvedChapterWarning)
    return res.item
  })

  if (fixedInvariants === 0 && alignedVolumes === 0) return
  if (!dryRun) await deps.saveForeshadowing(projectPath, { items: nextItems, lastUpdated: new Date().toISOString() })
  if (fixedInvariants > 0) actions.push({ action: "fix_foreshadowing_invariants", domain: "foreshadowing", applied: !dryRun, affectedCount: fixedInvariants, detail: `修复 ${fixedInvariants} 条伏笔状态/章号不变量` })
  if (alignedVolumes > 0) actions.push({ action: "align_foreshadowing_volume", domain: "foreshadowing", applied: !dryRun, affectedCount: alignedVolumes, detail: `重新对齐 ${alignedVolumes} 条伏笔的 targetVolume` })
}

/**
 * 活体账本安全幂等自愈入口（默认 `dryRun: true`）：
 * 仅修复可确定性证明安全的账本腐烂（重绑死路径、压缩旧字段、回填资源水印、去重主键、修复伏笔不变量与跨卷对齐），
 * 绝不删除正式正文，绝不绕过各账本单写者 API；锁名复用各 store 共用项目锁（`projection-store:<pp>` / `source-taint:<pp>` / `promotions:<pp>`），消除 TOCTOU。
 */
export async function repairLedgerHygiene(
  projectPath: string,
  options: LedgerHygieneRepairOptions = {},
): Promise<LedgerHygieneRepairResult> {
  const pp = normalizePath(projectPath)
  const dryRun = options.dryRun !== false
  const pruneOrphans = options.pruneOrphanTaints === true
  const deps = buildDefaultDeps(options.deps)
  const actions: LedgerHygieneRepairActionResult[] = []
  const warnings: string[] = []

  return withProjectionStoreWriteLock(pp, async () => {
    const [chapters, outlineLoaded] = await Promise.all([
      deps.listChapters(pp).catch((err) => {
        const msg = `无法列举正式章节，跳过路径重绑：${toErrorMessage(err)}`
        logger.warn("ledger-hygiene", msg)
        warnings.push(msg)
        return []
      }),
      deps.loadOutline(pp).catch((err) => {
        logger.warn("ledger-hygiene", "loadOutlineModel failed during repair", { error: toErrorMessage(err) })
        return null
      }),
    ])

    const { byNumber: formalByNumber, duplicates: duplicateChapters } = buildFormalChapterMap(chapters)
    for (const [dupChapter, paths] of duplicateChapters) {
      warnings.push(
        `检测到第 ${dupChapter} 章存在 ${paths.length} 个重复正式章节文件（${paths.join(" / ")}），已跳过该章路径重绑，请人工消歧`,
      )
    }
    const volumeRanges = buildOutlineVolumeRanges(outlineLoaded?.model ?? null)

    // source-taint：先在 source-taint 共用锁内读取快照，再由单写者 API 在各自 source-taint 锁内执行幂等落盘（避免同域锁重入）
    const taintLedger = await withProjectLock(sourceTaintLockKey(pp), () => deps.loadSourceTaint(pp))
    await repairSourceTaintEntries(pp, taintLedger, formalByNumber, duplicateChapters, dryRun, pruneOrphans, deps, actions)

    // resource-ledger & foreshadowing：直接处于外层 projection-store 共用项目锁保护下，与章节摄取/重建严格互斥
    const resourceStore = await deps.loadResources(pp)
    await repairResourceLedgerStore(pp, resourceStore, dryRun, deps, actions)

    const foreshadowStore = await deps.loadForeshadowing(pp)
    await repairForeshadowingStore(pp, foreshadowStore, volumeRanges, dryRun, deps, actions, warnings)

    // #139.P2b: 接线 compactPromotionRecords（其内部持有 promotions:<pp> 共用项目锁）
    try {
      const promoRes = await deps.compactPromotions(pp, { dryRun })
      if (promoRes.compacted) {
        actions.push({
          action: "compact_promotions",
          domain: "promotions",
          applied: !dryRun,
          affectedCount: Math.max(1, promoRes.prunedCount),
          detail: `压缩晋升台账终态记录（records ${promoRes.recordsBefore} -> ${promoRes.recordsAfter}，bytes ${promoRes.bytesBefore} -> ${promoRes.bytesAfter}）`,
        })
      }
    } catch (err) {
      const msg = `压缩晋升台账失败（已跳过）：${toErrorMessage(err)}`
      logger.warn("ledger-hygiene", msg)
      warnings.push(msg)
    }

    const totalPlannedChanges = actions.reduce((sum, a) => sum + a.affectedCount, 0)
    const totalAppliedChanges = actions.filter((a) => a.applied).reduce((sum, a) => sum + a.affectedCount, 0)

    return {
      projectPath: pp, dryRun, repairedAt: new Date().toISOString(),
      totalPlannedChanges, totalAppliedChanges, actions, warnings,
    }
  })
}
