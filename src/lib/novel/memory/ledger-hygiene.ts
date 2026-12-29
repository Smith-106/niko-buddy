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
import { isDeathStatus } from "../chapter/chapter-ingest-store-apply"
import { isMissingFile } from "../chapter/chapter-ingest-utils"
import { parseChapterOrdinal } from "../chapter/chapter-typography"
import { readDraftChapterNumber } from "../chapter/draft-manager"
import {
  FORESHADOWING_MAX_CHAPTER,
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
import { foldConflictsPath } from "./promotion-bridge"
import {
  loadResourceLedger,
  saveResourceLedger,
  type ResourceEntry,
  type ResourceLedgerStore,
} from "./resource-ledger"
import { mergeResourceEntriesByCanonicalKey, normalizeResourceCanonicalKey } from "./resource-ledger-slice"
import {
  compactSourceTaintLedger,
  loadSourceTaintLedger,
  propagateDeletedChapterSourceTaintInStore,
  rebindChapterSourceTaintInStore,
  type SourceBoundChapterEntry,
  type SourceTaintLedger,
} from "./source-taint-tracker"

export type LedgerHygieneSeverity = "P0" | "P1" | "P2"
export type LedgerHygieneDomain = "source_taint" | "resource_ledger" | "foreshadowing" | "fold_conflicts" | "snapshot"

export interface LedgerHygieneFinding {
  domain: LedgerHygieneDomain; code: string; severity: LedgerHygieneSeverity; message: string
  chapterNumber?: number; subject?: string; repairable: boolean; suggestedAction?: string
}

export type LedgerHygieneRepairAction =
  | "rebind_taint_path" | "compact_taint_ledger" | "prune_orphan_taint"
  | "backfill_resource_audit_chapter" | "dedupe_resource_entries" | "normalize_resource_entry"
  | "fix_foreshadowing_invariants" | "align_foreshadowing_volume" | "reconcile_fold_conflicts"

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

export type SnapshotSanityIssueCode =
  | "MALFORMED_JSON" | "INVALID_SNAPSHOT_SHAPE" | "INVALID_CHAPTER_NUMBER" | "CHAPTER_NUMBER_MISMATCH"
  | "OVERSIZED_PAYLOAD" | "HOLLOW_SNAPSHOT" | "HOLLOW_DETAIL_FIELDS"
  | "LIVING_CHARACTER_DEATH_WORD_CONTAMINATION" | "CONTRADICTORY_ENTITY_DELTA"
  | "DUPLICATE_ENTITY_DELTA" | "UNREGISTERED_ENTITY" | "LEGACY_NOISE_RESIDUE"

export interface SnapshotSanityIssue {
  code: SnapshotSanityIssueCode; severity: "P0" | "P1"; message: string; field?: string; entity?: string
}

export interface ValidateChapterSnapshotSanityOptions {
  expectedChapterNumber?: number
  knownLivingCharacters?: ReadonlySet<string> | readonly string[]
  registeredEntities?: ReadonlySet<string> | readonly string[]
  strictUnregisteredEntities?: boolean; strictHollowCheck?: boolean; allowUnverifiedDeaths?: boolean
  maxPayloadBytes?: number; maxArrayLength?: number
}

export interface SnapshotSanityResult {
  ok: boolean; chapterNumber: number | null
  blockingIssues: SnapshotSanityIssue[]; warnings: SnapshotSanityIssue[]; summary: string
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
const DEFAULT_MAX_SNAPSHOT_BYTES = 512 * 1024
const DEFAULT_MAX_ARRAY_LENGTH = 500
const PLACEHOLDER_SUMMARY_RE = /^(?:todo|tbd|n\/a|none|null|无|略|暂无|待补充|\.{2,}|-+)$/i
const LEGACY_WIKI_CHAPTERS_RE = /(?:^|\/)wiki\/chapters(?:\/|$)/i
const LEGACY_NOISE_RE = /```(?:json|markdown)?|<{7}|>{7}/i
const LIVING_DEATH_FALSE_POSITIVE_RE =
  /(?:濒死|垂死|险死|差点死|必死|未死|仍活|活着|存活|生还|脱险|死气|死雾|死劫|死志|死尸|尸体|亡魂|亡灵|目睹[^，。；]*死|看到[^，。；]*死|听到[^，。；]*死|闻讯[^，。；]*死|以为[^，。；]*死)/u
const CONFIRMED_DEATH_EVENT_RE =
  /(?:身亡|阵亡|战死|陨落|死亡|去世|逝世|殒命|毙命|伏诛|处决|被杀|斩杀|断气)/u
const DEATH_CORROBORATION_NEGATION_RE =
  /(?:没死|未死|假死|诈死|险死|濒死|垂死|险些|差点|以为|误以为|传言|谣传|存活|活着|生还|脱险|目睹|看到|听到|闻讯|(?:并未|没有|未曾)[^，,。；;\n]{0,2}(?:死|身亡|阵亡|战死|陨落|去世|逝世|殒命|毙命|伏诛|处决|被杀|斩杀|断气))/u
const DEATH_CORROBORATION_CLAUSE_SPLIT_RE = /[，,；;。！？!?\n]+/
const DEATH_CORROBORATION_MAX_GAP = 24
const ALIVE_SIGNAL_RE =
  /(?:存活|生还|活跃|无恙|平安|脱困|行动正常|恢复|苏醒|继续前行)/u

function buildDefaultDeps(overrides?: Partial<LedgerHygieneDeps>): LedgerHygieneDeps {
  return {
    listChapters: (pp) => listScopeFiles(pp, "chapters"),
    loadSourceTaint: loadSourceTaintLedger,
    compactSourceTaint: compactSourceTaintLedger,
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
): { byNumber: Map<number, string>; maxChapter: number } {
  const byNumber = new Map<number, string>()
  let maxChapter = 0
  for (const ch of chapters) {
    const num = extractChapterNum(ch)
    if (num === undefined) continue
    byNumber.set(num, normalizePath(ch.path))
    if (num > maxChapter) maxChapter = num
  }
  return { byNumber, maxChapter }
}

function isStaleTaintPath(entryPath: string, formalPath: string | undefined): boolean {
  if (!entryPath) return false
  if (formalPath) return entryPath.toLowerCase() !== formalPath.toLowerCase()
  return LEGACY_WIKI_CHAPTERS_RE.test(entryPath)
}

function auditSourceTaintLedger(
  ledger: SourceTaintLedger,
  formalByNumber: ReadonlyMap<number, string>,
  findings: LedgerHygieneFinding[],
  proposals: LedgerHygieneRepairProposal[],
): { total: number; deadPaths: number; needsReview: number } {
  const entries = Object.values(ledger.entries)
  let deadPaths = 0
  let needsReview = 0
  let orphanCount = 0
  let legacyBloatCount = 0

  for (const entry of entries) {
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
    if (formalByNumber.size > 0 && !formalPath) {
      orphanCount += 1
      findings.push({
        domain: "source_taint", code: "TAINT_ORPHAN_CHAPTER", severity: "P1",
        chapterNumber: entry.chapterNumber, repairable: true, suggestedAction: "prune_orphan_taint",
        message: `污点台账第 ${entry.chapterNumber} 章在正式章节目录中不存在（孤儿条目）`,
      })
    } else if (isStaleTaintPath(entryPath, formalPath)) {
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
  let broken = false
  if (item.status === "resolved" && item.resolvedChapter === undefined) {
    broken = true
    findings.push({
      domain: "foreshadowing", code: "FORESHADOWING_RESOLVED_MISSING_CHAPTER", severity: "P1",
      subject: label, repairable: true, suggestedAction: "fix_foreshadowing_invariants",
      message: `已回收伏笔「${label}」缺少 resolvedChapter`,
    })
  }
  const isActive = item.status === "planted" || item.status === "advanced"
  if (isActive && item.resolvedChapter !== undefined) {
    broken = true
    findings.push({
      domain: "foreshadowing", code: "FORESHADOWING_ACTIVE_HAS_RESOLVED_CHAPTER", severity: "P1",
      subject: label, repairable: true, suggestedAction: "fix_foreshadowing_invariants",
      message: `活跃伏笔「${label}」(${item.status}) 残留 resolvedChapter=${item.resolvedChapter}`,
    })
  }
  if (item.resolvedChapter !== undefined && item.resolvedChapter < item.plantedChapter) {
    broken = true
    findings.push({
      domain: "foreshadowing", code: "FORESHADOWING_RESOLVED_BEFORE_PLANTED", severity: "P0",
      subject: label, repairable: true, suggestedAction: "fix_foreshadowing_invariants",
      message: `伏笔「${label}」回收章(${item.resolvedChapter}) 早于埋设章(${item.plantedChapter})`,
    })
  }
  if (item.advancedChapters.some((ch) => ch < item.plantedChapter)) {
    broken = true
    findings.push({
      domain: "foreshadowing", code: "FORESHADOWING_ADVANCED_BEFORE_PLANTED", severity: "P1",
      subject: label, repairable: true, suggestedAction: "fix_foreshadowing_invariants",
      message: `伏笔「${label}」推进章号早于埋设章(${item.plantedChapter})`,
    })
  }
  return broken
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

function toStringSet(input?: ReadonlySet<string> | readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const item of input ?? []) {
    const trimmed = item.trim()
    if (trimmed) out.add(trimmed)
  }
  return out
}

function parseSnapshotInput(
  snapshot: unknown,
  maxBytes: number,
  blocking: SnapshotSanityIssue[],
): Record<string, unknown> | null {
  if (typeof snapshot === "string") {
    const bytes = new TextEncoder().encode(snapshot).length
    if (bytes > maxBytes) {
      blocking.push({ code: "OVERSIZED_PAYLOAD", severity: "P0", message: `快照 JSON 体积 ${bytes} 字节超过安全上限 ${maxBytes} 字节` })
      return null
    }
    try {
      const parsed = JSON.parse(snapshot) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        blocking.push({ code: "INVALID_SNAPSHOT_SHAPE", severity: "P0", message: "快照根节点必须是 JSON 对象" })
        return null
      }
      return parsed as Record<string, unknown>
    } catch (err) {
      blocking.push({ code: "MALFORMED_JSON", severity: "P0", message: `快照 JSON 语法损坏：${toErrorMessage(err)}` })
      return null
    }
  }
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    blocking.push({ code: "INVALID_SNAPSHOT_SHAPE", severity: "P0", message: "快照必须是纯对象或合法 JSON 字符串" })
    return null
  }
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot)).length
  if (bytes > maxBytes) {
    blocking.push({ code: "OVERSIZED_PAYLOAD", severity: "P0", message: `快照对象序列化体积 ${bytes} 字节超过安全上限 ${maxBytes} 字节` })
    return null
  }
  return snapshot as Record<string, unknown>
}

function checkSnapshotSummaryAndDetails(
  obj: Record<string, unknown>,
  options: ValidateChapterSnapshotSanityOptions,
  blocking: SnapshotSanityIssue[],
  warnings: SnapshotSanityIssue[],
): void {
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : ""
  if (!summary || PLACEHOLDER_SUMMARY_RE.test(summary)) {
    blocking.push({
      code: "HOLLOW_SNAPSHOT", severity: "P0", field: "summary",
      message: "快照 summary 为空或仅为占位符，禁止空壳快照入库",
    })
  }
  if (LEGACY_NOISE_RE.test(summary) || (typeof obj.chapterId === "string" && LEGACY_NOISE_RE.test(obj.chapterId))) {
    blocking.push({
      code: "LEGACY_NOISE_RESIDUE", severity: "P0", field: "summary",
      message: "快照包含未清理的 Markdown 代码围栏或冲突残留标记",
    })
  }
  if (typeof obj.chapterId === "string" && LEGACY_WIKI_CHAPTERS_RE.test(obj.chapterId)) {
    warnings.push({
      code: "LEGACY_NOISE_RESIDUE", severity: "P1", field: "chapterId",
      message: `chapterId 包含旧路径前缀：${obj.chapterId}`,
    })
  }

  const detailKeys = ["characterDetails", "locationDetails", "organizationDetails", "itemDetails", "eventDetails"] as const
  const allDetailFieldsPresent = detailKeys.every(
    (k) => obj[k] !== undefined && typeof obj[k] === "object" && obj[k] !== null && !Array.isArray(obj[k]),
  )
  const allDetailFieldsEmpty =
    allDetailFieldsPresent && detailKeys.every((k) => Object.keys(obj[k] as Record<string, unknown>).length === 0)
  const coreKeys = ["characters", "locations", "organizations", "items", "events", "characterStateChanges", "newCanonFacts", "timelineEvents"] as const
  const totalCoreItems = coreKeys.reduce((sum, k) => sum + (Array.isArray(obj[k]) ? (obj[k] as unknown[]).length : 0), 0)

  if (allDetailFieldsEmpty) {
    blocking.push({
      code: "HOLLOW_DETAIL_FIELDS", severity: "P0", field: "characterDetails",
      message: "快照 5 个核心明细字段（character/location/organization/item/eventDetails）全部为空壳，拒绝入库",
    })
  } else if (options.strictHollowCheck && totalCoreItems === 0) {
    blocking.push({
      code: "HOLLOW_SNAPSHOT", severity: "P0",
      message: "严格空壳模式下快照未包含任何实体、事件、状态变更或正史事实",
    })
  }
}

function collectCorroboratedDeathCorpus(obj: Record<string, unknown>): string {
  const parts: string[] = []
  for (const field of ["events", "timelineEvents", "newCanonFacts"] as const) {
    const arr = obj[field]
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      if (typeof item === "string") parts.push(item)
    }
  }
  if (obj.eventDetails && typeof obj.eventDetails === "object" && !Array.isArray(obj.eventDetails)) {
    for (const [k, v] of Object.entries(obj.eventDetails as Record<string, unknown>)) {
      parts.push(k)
      if (!v || typeof v !== "object") continue
      const rec = v as Record<string, unknown>
      if (typeof rec.process === "string") parts.push(rec.process)
      if (typeof rec.cause === "string") parts.push(rec.cause)
    }
  }
  return parts.join("\n")
}

function hasCorroboratedDeathInCorpus(character: string, corpus: string): boolean {
  if (!character || !corpus) return false
  const deathRe = new RegExp(CONFIRMED_DEATH_EVENT_RE.source, "gu")
  for (const clause of corpus.split(DEATH_CORROBORATION_CLAUSE_SPLIT_RE)) {
    if (!clause.includes(character) || DEATH_CORROBORATION_NEGATION_RE.test(clause)) continue
    deathRe.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = deathRe.exec(clause)) !== null) {
      const cueStart = match.index
      const cueEnd = cueStart + match[0].length
      for (let pos = clause.indexOf(character); pos !== -1; pos = clause.indexOf(character, pos + 1)) {
        const charEnd = pos + character.length
        const gap = cueStart >= charEnd ? cueStart - charEnd : pos >= cueEnd ? pos - cueEnd : 0
        if (gap <= DEATH_CORROBORATION_MAX_GAP) return true
      }
    }
  }
  return false
}

function parseCharacterStateChangeLine(line: string): { character: string; status: string } | null {
  const idx = line.search(/[:：]/)
  if (idx <= 0) return null
  const character = line.slice(0, idx).trim()
  const status = line.slice(idx + 1).trim()
  return character && status ? { character, status } : null
}

function isTrackedLivingForDeathCheck(
  character: string,
  knownLiving: ReadonlySet<string>,
  presentSet: ReadonlySet<string>,
): boolean {
  if (knownLiving.size === 0 && presentSet.size === 0) return true
  return knownLiving.has(character) || presentSet.has(character)
}

function checkCharacterStateDeltas(
  obj: Record<string, unknown>,
  options: ValidateChapterSnapshotSanityOptions,
  blocking: SnapshotSanityIssue[],
  warnings: SnapshotSanityIssue[],
): void {
  const changes = Array.isArray(obj.characterStateChanges)
    ? obj.characterStateChanges.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : []
  if (changes.length === 0) return

  const knownLiving = toStringSet(options.knownLivingCharacters)
  const presentSet = toStringSet(
    Array.isArray(obj.presentCharacters) ? obj.presentCharacters.filter((v): v is string => typeof v === "string") : [],
  )
  const deathCorpus = collectCorroboratedDeathCorpus(obj)
  const seenExact = new Set<string>()
  const vitalByChar = new Map<string, { sawDeath: boolean; sawAlive: boolean }>()

  for (const rawLine of changes) {
    const normalized = rawLine.trim()
    if (seenExact.has(normalized)) {
      warnings.push({
        code: "DUPLICATE_ENTITY_DELTA", severity: "P1", field: "characterStateChanges",
        message: `重复的角色状态变更条目：${normalized}`,
      })
      continue
    }
    seenExact.add(normalized)
    const parsed = parseCharacterStateChangeLine(normalized)
    if (!parsed) continue

    const triggersDeath = isDeathStatus(parsed.status)
    const triggersAlive = ALIVE_SIGNAL_RE.test(parsed.status)
    const vital = vitalByChar.get(parsed.character) ?? { sawDeath: false, sawAlive: false }
    if (triggersDeath) vital.sawDeath = true
    if (triggersAlive) vital.sawAlive = true
    vitalByChar.set(parsed.character, vital)

    if (!triggersDeath) continue
    const hasFalsePositive = LIVING_DEATH_FALSE_POSITIVE_RE.test(parsed.status)
    const hasCorroboration = hasCorroboratedDeathInCorpus(parsed.character, deathCorpus)
    const isTrackedLiving = isTrackedLivingForDeathCheck(parsed.character, knownLiving, presentSet)
    if (hasFalsePositive || (!options.allowUnverifiedDeaths && isTrackedLiving && !hasCorroboration)) {
      blocking.push({
        code: "LIVING_CHARACTER_DEATH_WORD_CONTAMINATION", severity: "P0",
        field: "characterStateChanges", entity: parsed.character,
        message: `活人状态字段误含死亡词拦截：角色「${parsed.character}」状态「${parsed.status}」会触发 isAlive=false，但缺乏明确死亡事件佐证或含存活/目击/濒死语境`,
      })
    }
  }

  for (const [char, vital] of vitalByChar) {
    if (vital.sawDeath && vital.sawAlive) {
      blocking.push({
        code: "CONTRADICTORY_ENTITY_DELTA", severity: "P0", field: "characterStateChanges", entity: char,
        message: `同一快照内角色「${char}」同时出现存活与死亡相互矛盾的状态变更`,
      })
    }
  }
}

function checkSnapshotArrayLimits(
  obj: Record<string, unknown>,
  maxArrayLen: number,
  blocking: SnapshotSanityIssue[],
): void {
  for (const [key, val] of Object.entries(obj)) {
    if (Array.isArray(val) && val.length > maxArrayLen) {
      blocking.push({
        code: "OVERSIZED_PAYLOAD", severity: "P0", field: key,
        message: `快照数组字段 ${key} 长度 ${val.length} 超过安全上限 ${maxArrayLen}`,
      })
    }
  }
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function checkSnapshotRegisteredEntities(
  obj: Record<string, unknown>,
  options: ValidateChapterSnapshotSanityOptions,
  blocking: SnapshotSanityIssue[],
  warnings: SnapshotSanityIssue[],
): void {
  const registered = toStringSet(options.registeredEntities)
  if (registered.size === 0) return

  const entityIsNew = asPlainRecord(obj.entityIsNew)
  const pairs: ReadonlyArray<[string, string]> = [
    ["characters", "characterDetails"],
    ["locations", "locationDetails"],
    ["organizations", "organizationDetails"],
    ["items", "itemDetails"],
  ]
  const isStrict = options.strictUnregisteredEntities !== false
  const target = isStrict ? blocking : warnings

  for (const [arrKey, detailKey] of pairs) {
    const arr = Array.isArray(obj[arrKey]) ? obj[arrKey] : []
    const detailMap = asPlainRecord(obj[detailKey])
    for (const rawName of arr) {
      const name = typeof rawName === "string" ? rawName.trim() : ""
      if (!name || registered.has(name) || entityIsNew[name] === true || name in detailMap) continue
      target.push({
        code: "UNREGISTERED_ENTITY", severity: isStrict ? "P0" : "P1", field: arrKey, entity: name,
        message: `未注册实体「${name}」（${arrKey}）：既不在已注册实体库中，也未标记 entityIsNew=true 或补充 ${detailKey}`,
      })
    }
  }
}

/**
 * 入库前快照防毒门（纯确定性校验，零磁盘写入）：
 * 拦截格式损坏、非法章号、超长载荷、空壳快照、活人状态误含死亡词、矛盾实体增量与未注册实体。
 */
export function validateChapterSnapshotSanity(
  snapshot: unknown,
  options: ValidateChapterSnapshotSanityOptions = {},
): SnapshotSanityResult {
  const blockingIssues: SnapshotSanityIssue[] = []
  const warnings: SnapshotSanityIssue[] = []
  const obj = parseSnapshotInput(snapshot, options.maxPayloadBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES, blockingIssues)
  if (!obj) {
    return {
      ok: false, chapterNumber: null, blockingIssues, warnings,
      summary: blockingIssues.map((i) => i.message).join("；"),
    }
  }

  const rawChapter = obj.chapterNumber
  const validChapter =
    typeof rawChapter === "number" && Number.isInteger(rawChapter) && rawChapter >= 1 && rawChapter <= FORESHADOWING_MAX_CHAPTER
  const chapterNumber = validChapter ? rawChapter : null
  if (!validChapter) {
    blockingIssues.push({
      code: "INVALID_CHAPTER_NUMBER", severity: "P0", field: "chapterNumber",
      message: `快照 chapterNumber 非法（收到 ${String(rawChapter)}），必须为 1..${FORESHADOWING_MAX_CHAPTER} 的正整数`,
    })
  } else if (options.expectedChapterNumber !== undefined && rawChapter !== options.expectedChapterNumber) {
    blockingIssues.push({
      code: "CHAPTER_NUMBER_MISMATCH", severity: "P0", field: "chapterNumber",
      message: `快照章号不匹配（expected=${options.expectedChapterNumber}, actual=${rawChapter}）`,
    })
  }

  checkSnapshotSummaryAndDetails(obj, options, blockingIssues, warnings)
  checkCharacterStateDeltas(obj, options, blockingIssues, warnings)
  checkSnapshotArrayLimits(obj, options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH, blockingIssues)
  checkSnapshotRegisteredEntities(obj, options, blockingIssues, warnings)

  const ok = blockingIssues.length === 0
  const summary = ok
    ? warnings.length > 0 ? `快照预检通过（含 ${warnings.length} 条 P1 提示）` : "快照预检通过（0 阻塞 / 0 告警）"
    : `快照防毒门拦截（${blockingIssues.length} 项 P0）：${blockingIssues.map((i) => `[${i.code}] ${i.message}`).join("；")}`
  return { ok, chapterNumber, blockingIssues, warnings, summary }
}

async function auditRecentSnapshots(
  projectPath: string,
  count: number,
  allowUnverifiedDeaths: boolean,
  deps: LedgerHygieneDeps,
  findings: LedgerHygieneFinding[],
): Promise<number> {
  if (count <= 0) return 0
  let chapterNums: number[] = []
  try {
    chapterNums = await deps.listCommittedSnapshots(projectPath)
  } catch (err) {
    logger.warn("ledger-hygiene", "listSnapshots failed during hygiene audit", { error: toErrorMessage(err) })
    return 0
  }
  const latest = [...chapterNums].sort((a, b) => b - a).slice(0, count)
  let checked = 0
  for (const chapterNumber of latest) {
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

  const { byNumber: formalByNumber, maxChapter: latestChapter } = buildFormalChapterMap(chapters)
  const volumeRanges = buildOutlineVolumeRanges(outlineLoaded?.model ?? null)

  const taintStats = auditSourceTaintLedger(taintLedger, formalByNumber, findings, proposals)
  const resourceStats = auditResourceLedger(
    resourceStore, latestChapter, options.resourceStaleGapChapters ?? DEFAULT_RESOURCE_STALE_GAP, findings, proposals,
  )
  const foreshadowStats = auditForeshadowingStore(
    foreshadowStore, latestChapter, options.foreshadowingStaleChapters ?? DEFAULT_FORESHADOWING_STALE_GAP,
    volumeRanges, findings, proposals,
  )
  const foldStats = await auditFoldConflicts(pp, deps, findings, proposals)
  const snapshotsChecked = await auditRecentSnapshots(
    pp, options.checkLatestSnapshotsCount ?? 3, options.allowUnverifiedDeaths === true, deps, findings,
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
): { rebindTargets: Array<{ entry: SourceBoundChapterEntry; targetPath: string }>; orphanChapters: number[] } {
  const rebindTargets: Array<{ entry: SourceBoundChapterEntry; targetPath: string }> = []
  const orphanChapters: number[] = []
  for (const entry of Object.values(taintLedger.entries)) {
    const formalPath = formalByNumber.get(entry.chapterNumber)
    if (formalPath) {
      const current = entry.path ? normalizePath(entry.path) : ""
      if (!current || current.toLowerCase() !== formalPath.toLowerCase()) {
        rebindTargets.push({ entry, targetPath: formalPath })
      }
    } else if (formalByNumber.size > 0) {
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
  dryRun: boolean,
  pruneOrphans: boolean,
  deps: LedgerHygieneDeps,
  actions: LedgerHygieneRepairActionResult[],
): Promise<void> {
  const { rebindTargets, orphanChapters } = partitionSourceTaintRepairTargets(taintLedger, formalByNumber)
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
): { item: Foreshadowing; invariantFixed: boolean; volumeAligned: boolean } {
  const item = sanitizeForeshadowingItem(raw)
  let invariantFixed = false
  let volumeAligned = false

  const filteredAdv = item.advancedChapters.filter((ch) => ch >= item.plantedChapter)
  if (filteredAdv.length !== item.advancedChapters.length) {
    item.advancedChapters = filteredAdv
    invariantFixed = true
  }
  if ((item.status === "planted" || item.status === "advanced") && item.resolvedChapter !== undefined) {
    delete item.resolvedChapter
    invariantFixed = true
  } else if (item.status === "resolved") {
    const floor = Math.max(item.plantedChapter, ...item.advancedChapters)
    if (item.resolvedChapter === undefined || item.resolvedChapter < item.plantedChapter) {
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
  return { item, invariantFixed, volumeAligned }
}

async function repairForeshadowingStore(
  projectPath: string,
  store: ForeshadowingStore,
  volumeRanges: ReadonlyMap<number, [number, number]>,
  dryRun: boolean,
  deps: LedgerHygieneDeps,
  actions: LedgerHygieneRepairActionResult[],
): Promise<void> {
  let fixedInvariants = 0
  let alignedVolumes = 0
  const nextItems = store.items.map((raw) => {
    const res = repairSingleForeshadowingItem(raw, volumeRanges)
    if (res.invariantFixed) fixedInvariants += 1
    if (res.volumeAligned) alignedVolumes += 1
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
 * 绝不删除正式正文，绝不绕过各账本单写者 API。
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

  return withProjectLock(`ledger-hygiene:${pp}`, async () => {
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

    const { byNumber: formalByNumber } = buildFormalChapterMap(chapters)
    const volumeRanges = buildOutlineVolumeRanges(outlineLoaded?.model ?? null)

    const taintLedger = await deps.loadSourceTaint(pp)
    await repairSourceTaintEntries(pp, taintLedger, formalByNumber, dryRun, pruneOrphans, deps, actions)

    const resourceStore = await deps.loadResources(pp)
    await repairResourceLedgerStore(pp, resourceStore, dryRun, deps, actions)

    const foreshadowStore = await deps.loadForeshadowing(pp)
    await repairForeshadowingStore(pp, foreshadowStore, volumeRanges, dryRun, deps, actions)

    const totalPlannedChanges = actions.reduce((sum, a) => sum + a.affectedCount, 0)
    const totalAppliedChanges = actions.filter((a) => a.applied).reduce((sum, a) => sum + a.affectedCount, 0)

    return {
      projectPath: pp, dryRun, repairedAt: new Date().toISOString(),
      totalPlannedChanges, totalAppliedChanges, actions, warnings,
    }
  })
}
