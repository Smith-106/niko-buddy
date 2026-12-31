// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * volume-handoff-pack.ts — Issue #219-2：持久化零截断「跨卷交接包（Volume Handoff Pack）」。
 *
 * 1. `generateVolumeHandoffPack`：零截断聚合本卷期末多账户余额 + `reconcileDoubleEntryLedgers` 核账、
 *    主角/核心配角境界与常驻槽位快照、全量未结案伏笔与长线、全量活跃保密锁、本卷高权重专名/实体，
 *    原子落盘至 `.novel/handoffs/vol-NN-handoff.json` 与 `.novel/handoffs/vol-NN-handoff.md`，
 *    并写入基于 `computeCheckpointDigestOf` 的确定性 SHA-256 校验和。
 * 2. `loadLatestVolumeHandoffPack`：读取上一卷（或最新）交接包，校验 SHA-256 并格式化为高优先级 L1 锚点区块。
 */

import { createDirectory, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import {
  createEmptySecrecyLocksStore,
  loadSecrecyLocks,
  type SecrecyLockRule,
  type SecrecyLocksStore,
} from "@/lib/novel/canon"
import {
  createEmptyCharacterStateStore,
  loadCharacterStates,
  type CharacterCultivationProgress,
  type CharacterState,
  type CharacterStateStore,
} from "@/lib/novel/character"
import {
  createEmptyStoryCompass,
  loadOutlineModel,
  loadStoryCompass,
  type OutlineModel,
  type OutlineModelLoadResult,
  type OutlineModelVolume,
  type StoryCompass,
} from "@/lib/novel/director"
import {
  createEmptyForeshadowingStore,
  createEmptyResourceLedgerStore,
  loadForeshadowingTracker,
  loadResourceLedger,
  type Foreshadowing,
  type ForeshadowingStore,
  type ResourceEntry,
  type ResourceLedgerStore,
} from "@/lib/novel/memory"
import { computeCheckpointDigest, stableCheckpointStringify } from "@/lib/novel/pipeline"
import {
  loadCanonicalTerms,
  type CanonicalTermsStore,
} from "@/lib/novel/planning"
import {
  reconcileDoubleEntryLedgers,
  type DoubleEntryReconciliationReport,
  type DoubleEntryVolumeInput,
} from "@/lib/novel/review"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

const VOLUME_HANDOFF_DIR = ".novel/handoffs"
const VOLUME_HANDOFF_SCHEMA_VERSION = 1 as const
const ACCOUNT_STATE_REL_PATH = ".novel/account-state.json"
const HANDOFF_JSON_NAME_RE = /^vol-(\d+)-handoff\.json$/i
const MISSING_FILE_RE = /enoent|no such file|not found|does not exist|cannot find|不存在|找不到/i

export interface VolumeHandoffAccountBalance {
  accountKey: string
  closingBalance: number
  unit?: string
  kind?: string
  holder?: string
  lastChapter?: number
  source: "double_entry_ledger" | "account_state" | "resource_ledger"
}

export interface VolumeHandoffCharacterSnapshot {
  characterName: string
  isProtagonist: boolean
  roleWeight: number
  currentLocation: string
  status: string
  isAlive: boolean
  deathChapter?: number
  cultivation?: CharacterCultivationProgress
  equipment: string[]
  abilities: string[]
  permanentSlots: Record<string, unknown>
  lastUpdatedChapter: number
  lastSeenChapter?: number
}

export interface VolumeHandoffOpenForeshadowing {
  id: string
  name: string
  description: string
  status: string
  plantedChapter: number
  advancedChapters: number[]
  horizon?: string
  targetVolume?: number
  targetPayoffRange?: [number, number]
  nextTouchChapter?: number
  relatedCharacters: string[]
}

export interface VolumeHandoffSecrecyLock {
  secretId: string
  title: string
  description?: string
  holders: string[]
  forbiddenWitnesses: string[]
  triggerLexemes: string[]
  unlockCondition?: string
  plantedChapter?: number
}

export interface VolumeHandoffIntroducedEntity {
  name: string
  category: string
  weight: number
  source: "canonical_terms" | "outline_volume" | "character_state" | "resource_ledger"
  firstSeenChapter?: number
  note?: string
}

export interface VolumeHandoffPack {
  schemaVersion: 1
  volume: number
  volumeTitle: string
  chapterRange: { start: number | null; end: number | null }
  generatedAt: string
  sha256: string
  accountBalances: VolumeHandoffAccountBalance[]
  ledgerReconciliation: DoubleEntryReconciliationReport
  characterSnapshots: VolumeHandoffCharacterSnapshot[]
  openForeshadowings: VolumeHandoffOpenForeshadowing[]
  openThreads: string[]
  activeSecrecyLocks: VolumeHandoffSecrecyLock[]
  introducedEntities: VolumeHandoffIntroducedEntity[]
  warnings: string[]
}

export interface GenerateVolumeHandoffPackOptions {
  volume: number
  volumeTitle?: string
  chapterRangeStart?: number
  chapterRangeEnd?: number
  volumeSummary?: string
}

export interface GenerateVolumeHandoffPackResult {
  volume: number
  jsonPath: string
  markdownPath: string
  sha256: string
  ledgerReconciliation: DoubleEntryReconciliationReport
  openForeshadowingCount: number
  activeSecrecyLockCount: number
  pack: VolumeHandoffPack
}

export interface VolumeHandoffAnchor {
  volume: number
  volumeTitle: string
  jsonPath: string
  markdownPath: string
  sha256: string
  checksumValid: boolean
  generatedAt: string
  accountBalanceCount: number
  characterSnapshotCount: number
  openForeshadowingCount: number
  openThreadCount: number
  activeSecrecyLockCount: number
  introducedEntityCount: number
  ledgerReconciliationOk: boolean
  promptBlock: string
  pack: VolumeHandoffPack
}

export interface VolumeHandoffPackDeps {
  readFile?: (path: string) => Promise<string>
  writeFileAtomic?: typeof writeFileAtomic
  createDirectory?: typeof createDirectory
  listDirectory?: (path: string, options?: { maxDepth?: number }) => Promise<FileNode[]>
  loadOutlineModel?: (projectPath: string) => Promise<OutlineModelLoadResult>
  loadCharacterStates?: (projectPath: string) => Promise<CharacterStateStore>
  loadResourceLedger?: (projectPath: string) => Promise<ResourceLedgerStore>
  loadForeshadowingTracker?: (projectPath: string) => Promise<ForeshadowingStore>
  loadSecrecyLocks?: (projectPath: string) => Promise<SecrecyLocksStore>
  loadStoryCompass?: (projectPath: string) => Promise<StoryCompass>
  loadCanonicalTerms?: (projectPath: string) => Promise<CanonicalTermsStore>
  now?: () => string
}

interface ParsedAccountStateFile {
  balances: VolumeHandoffAccountBalance[]
  permanentSlotsByCharacter: Map<string, Record<string, unknown>>
}

async function computeHandoffDigest(value: unknown): Promise<string> {
  return computeCheckpointDigest(stableCheckpointStringify(value))
}

function normalizeRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

function formatVolumeTag(volume: number): string {
  return `vol-${String(volume).padStart(2, "0")}`
}

async function safeLoadOptional<T>(
  label: string,
  loader: () => Promise<T>,
  fallback: T,
  warnings: string[],
): Promise<T> {
  try {
    return await loader()
  } catch (err) {
    const detail = toErrorMessage(err)
    if (!MISSING_FILE_RE.test(detail)) {
      logger.warn("mcp:volume-handoff-pack", `${label} load failed; degraded safely`, {
        error: detail,
      })
      warnings.push(`${label} 读取降级：${detail}`)
    }
    return fallback
  }
}

function readOptionalTrimmedField(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key]
  return typeof val === "string" && val.trim() ? val.trim() : undefined
}

function readNumericBalanceField(obj: Record<string, unknown>): number | undefined {
  for (const field of ["balance", "closing", "closingBalance", "amount"] as const) {
    const val = obj[field]
    if (typeof val === "number" && Number.isFinite(val)) return val
  }
  return undefined
}

function parseAccountBalanceRecord(
  key: string,
  raw: unknown,
): VolumeHandoffAccountBalance | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return { accountKey: key, closingBalance: raw, source: "account_state" }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const balance = readNumericBalanceField(obj)
  if (balance === undefined) return null
  const accountKey = readOptionalTrimmedField(obj, "accountKey") ?? key
  const unit = readOptionalTrimmedField(obj, "unit")
  const kind = readOptionalTrimmedField(obj, "kind")
  const holder = readOptionalTrimmedField(obj, "holder")
  const lastChapter =
    typeof obj.lastChapter === "number" && Number.isInteger(obj.lastChapter)
      ? obj.lastChapter
      : undefined
  return {
    accountKey,
    closingBalance: balance,
    ...(unit ? { unit } : {}),
    ...(kind ? { kind } : {}),
    ...(holder ? { holder } : {}),
    ...(lastChapter !== undefined ? { lastChapter } : {}),
    source: "account_state",
  }
}

function extractPermanentSlotsMap(raw: unknown): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>()
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map
  for (const [charName, slots] of Object.entries(raw as Record<string, unknown>)) {
    const trimmed = charName.trim()
    if (!trimmed || !slots || typeof slots !== "object" || Array.isArray(slots)) continue
    map.set(trimmed, { ...(slots as Record<string, unknown>) })
  }
  return map
}

async function loadOptionalAccountState(
  projectPath: string,
  reader: (path: string) => Promise<string>,
  warnings: string[],
): Promise<ParsedAccountStateFile> {
  const filePath = `${normalizeRoot(projectPath)}/${ACCOUNT_STATE_REL_PATH}`
  try {
    const rawText = await reader(filePath)
    const parsed = JSON.parse(rawText) as Record<string, unknown>
    const balances: VolumeHandoffAccountBalance[] = []
    if (Array.isArray(parsed.accounts)) {
      parsed.accounts.forEach((item, idx) => {
        const entry = parseAccountBalanceRecord(`account_${idx}`, item)
        if (entry) balances.push(entry)
      })
    } else if (parsed.accounts && typeof parsed.accounts === "object") {
      for (const [key, val] of Object.entries(parsed.accounts as Record<string, unknown>)) {
        const entry = parseAccountBalanceRecord(key, val)
        if (entry) balances.push(entry)
      }
    }
    if (parsed.balances && typeof parsed.balances === "object" && !Array.isArray(parsed.balances)) {
      for (const [key, val] of Object.entries(parsed.balances as Record<string, unknown>)) {
        const entry = parseAccountBalanceRecord(key, val)
        if (entry) balances.push(entry)
      }
    }
    const slotSource = parsed.permanentSlots ?? parsed.characterSlots
    return { balances, permanentSlotsByCharacter: extractPermanentSlotsMap(slotSource) }
  } catch (err) {
    const detail = toErrorMessage(err)
    if (!MISSING_FILE_RE.test(detail)) {
      logger.warn("mcp:volume-handoff-pack", "failed to read optional .novel/account-state.json", {
        filePath,
        error: detail,
      })
      warnings.push(`.novel/account-state.json 读取降级：${detail}`)
    }
    return { balances: [], permanentSlotsByCharacter: new Map() }
  }
}

function collectDoubleEntryClosingBalances(
  volumesWithKit: readonly DoubleEntryVolumeInput[],
  byKey: Map<string, VolumeHandoffAccountBalance>,
): void {
  for (const v of volumesWithKit) {
    const ledgers = [...(v.kit.continuityLedger ?? [])].sort((a, b) => a.chapter - b.chapter)
    for (const entry of ledgers) {
      for (const track of entry.balances) {
        const key = track.accountKey.trim()
        if (!key) continue
        byKey.set(key, {
          accountKey: key,
          closingBalance: track.closing,
          ...(track.unit ? { unit: track.unit } : {}),
          ...(track.kind ? { kind: track.kind } : {}),
          lastChapter: entry.chapter,
          source: "double_entry_ledger",
        })
      }
    }
  }
}

function mergeResourceLedgerBalances(
  resourceEntries: readonly ResourceEntry[],
  byKey: Map<string, VolumeHandoffAccountBalance>,
): void {
  for (const res of resourceEntries) {
    if (res.itemState === "consumed" || res.itemState === "destroyed") continue
    if (typeof res.currentBalance !== "number" || !Number.isFinite(res.currentBalance)) continue
    const key = `resource:${(res.canonicalKey ?? res.item).trim()}`
    if (byKey.has(key)) continue
    byKey.set(key, {
      accountKey: key,
      closingBalance: res.currentBalance,
      ...(res.unit ? { unit: res.unit } : {}),
      kind: "resource",
      ...(res.currentHolder ? { holder: res.currentHolder } : {}),
      ...(res.lastAuditedChapter !== undefined ? { lastChapter: res.lastAuditedChapter } : {}),
      source: "resource_ledger",
    })
  }
}

function collectVolumeReconciliationAndBalances(
  outlineModel: OutlineModel | null,
  targetVolume: number,
  accountStateBalances: readonly VolumeHandoffAccountBalance[],
  resourceEntries: readonly ResourceEntry[],
): {
  reconciliation: DoubleEntryReconciliationReport
  balances: VolumeHandoffAccountBalance[]
  volumeNode: OutlineModelVolume | undefined
} {
  const volumesWithKit: DoubleEntryVolumeInput[] = []
  let volumeNode: OutlineModelVolume | undefined
  for (const vol of outlineModel?.volumes ?? []) {
    if (vol.number === targetVolume) volumeNode = vol
    if (vol.number <= targetVolume && vol.productionKit) {
      volumesWithKit.push({ volume: vol.number, kit: vol.productionKit })
    }
  }

  const reconciliation =
    volumesWithKit.length > 0
      ? reconcileDoubleEntryLedgers({ volumes: volumesWithKit })
      : reconcileDoubleEntryLedgers({})

  const byKey = new Map<string, VolumeHandoffAccountBalance>()
  collectDoubleEntryClosingBalances(volumesWithKit, byKey)
  for (const acc of accountStateBalances) {
    if (!byKey.has(acc.accountKey)) byKey.set(acc.accountKey, acc)
  }
  mergeResourceLedgerBalances(resourceEntries, byKey)

  const balances = Array.from(byKey.values()).sort((a, b) => a.accountKey.localeCompare(b.accountKey))
  return { reconciliation, balances, volumeNode }
}

function buildCharacterSnapshots(
  characters: readonly CharacterState[],
  permanentSlotsByCharacter: Map<string, Record<string, unknown>>,
): VolumeHandoffCharacterSnapshot[] {
  const sorted = [...characters].sort((a, b) => {
    const pDiff = Number(b.isProtagonist === true) - Number(a.isProtagonist === true)
    if (pDiff !== 0) return pDiff
    const wDiff = (b.roleWeight ?? 0) - (a.roleWeight ?? 0)
    if (wDiff !== 0) return wDiff
    const appDiff = (b.appearanceCount ?? 0) - (a.appearanceCount ?? 0)
    if (appDiff !== 0) return appDiff
    return (b.lastSeenChapter ?? b.lastUpdatedChapter) - (a.lastSeenChapter ?? a.lastUpdatedChapter)
  })
  return sorted.map((ch) => ({
    characterName: ch.characterName,
    isProtagonist: ch.isProtagonist === true,
    roleWeight: ch.roleWeight ?? 0,
    currentLocation: ch.currentLocation,
    status: ch.status,
    isAlive: ch.isAlive !== false,
    ...(ch.deathChapter !== undefined ? { deathChapter: ch.deathChapter } : {}),
    ...(ch.cultivation ? { cultivation: { ...ch.cultivation } } : {}),
    equipment: [...(ch.equipment ?? [])],
    abilities: [...(ch.abilities ?? [])],
    permanentSlots: { ...(permanentSlotsByCharacter.get(ch.characterName) ?? {}) },
    lastUpdatedChapter: ch.lastUpdatedChapter,
    ...(ch.lastSeenChapter !== undefined ? { lastSeenChapter: ch.lastSeenChapter } : {}),
  }))
}

function collectOpenForeshadowings(items: readonly Foreshadowing[]): VolumeHandoffOpenForeshadowing[] {
  return items
    .filter((item) => item.status !== "resolved" && item.status !== "abandoned")
    .sort((a, b) => a.plantedChapter - b.plantedChapter || a.id.localeCompare(b.id))
    .map((item) => ({
      id: item.id,
      name: item.name,
      description: item.description,
      status: item.status,
      plantedChapter: item.plantedChapter,
      advancedChapters: [...item.advancedChapters],
      ...(item.horizon ? { horizon: item.horizon } : {}),
      ...(item.targetVolume !== undefined ? { targetVolume: item.targetVolume } : {}),
      ...(item.targetPayoffRange ? { targetPayoffRange: [...item.targetPayoffRange] as [number, number] } : {}),
      ...(item.nextTouchChapter !== undefined ? { nextTouchChapter: item.nextTouchChapter } : {}),
      relatedCharacters: [...item.relatedCharacters],
    }))
}

function collectActiveSecrecyLocks(locks: readonly SecrecyLockRule[]): VolumeHandoffSecrecyLock[] {
  return locks
    .filter((lock) => (lock.status ?? "active") === "active")
    .sort((a, b) => (a.plantedChapter ?? 0) - (b.plantedChapter ?? 0) || a.secretId.localeCompare(b.secretId))
    .map((lock) => ({
      secretId: lock.secretId,
      title: lock.title?.trim() || lock.secretId,
      ...(lock.description ? { description: lock.description } : {}),
      holders: [...lock.holders],
      forbiddenWitnesses: [...lock.forbiddenWitnesses],
      triggerLexemes: [...lock.triggerLexemes],
      ...(lock.unlockCondition ? { unlockCondition: lock.unlockCondition } : {}),
      ...(lock.plantedChapter !== undefined ? { plantedChapter: lock.plantedChapter } : {}),
    }))
}

function isWithinChapterRange(
  chapter: number | undefined,
  range: { start: number | null; end: number | null },
): boolean {
  if (chapter === undefined) return false
  if (range.start !== null && chapter < range.start) return false
  if (range.end !== null && chapter > range.end) return false
  return true
}

function mergeOutlineVolumeEntities(
  volumeNode: OutlineModelVolume | undefined,
  byName: Map<string, VolumeHandoffIntroducedEntity>,
): void {
  if (!volumeNode) return
  const entityFreq = new Map<string, { count: number; firstChapter: number }>()
  for (const ch of volumeNode.chapters) {
    for (const rawName of ch.entities) {
      const name = rawName.trim()
      if (!name) continue
      const prev = entityFreq.get(name)
      if (!prev) {
        entityFreq.set(name, { count: 1, firstChapter: ch.chapter })
      } else {
        prev.count += 1
        prev.firstChapter = Math.min(prev.firstChapter, ch.chapter)
      }
    }
  }
  for (const [name, stat] of entityFreq.entries()) {
    const existing = byName.get(name)
    const weight = 50 + stat.count * 10
    if (!existing || weight > existing.weight) {
      byName.set(name, {
        name,
        category: existing?.category ?? "volume_entity",
        weight: Math.max(weight, existing?.weight ?? 0),
        source: existing?.source ?? "outline_volume",
        firstSeenChapter: stat.firstChapter,
        ...(existing?.note ? { note: existing.note } : {}),
      })
    }
  }
}

function collectIntroducedEntities(input: {
  canonicalTerms: CanonicalTermsStore
  volumeNode: OutlineModelVolume | undefined
  characters: readonly CharacterState[]
  resources: readonly ResourceEntry[]
  chapterRange: { start: number | null; end: number | null }
}): VolumeHandoffIntroducedEntity[] {
  const byName = new Map<string, VolumeHandoffIntroducedEntity>()

  for (const term of input.canonicalTerms.terms) {
    const name = term.canonical.trim()
    if (!name) continue
    byName.set(name, {
      name,
      category: term.category,
      weight: 100,
      source: "canonical_terms",
      ...(term.note ? { note: term.note } : {}),
    })
  }

  mergeOutlineVolumeEntities(input.volumeNode, byName)

  for (const ch of input.characters) {
    const name = ch.characterName.trim()
    if (!name || byName.has(name)) continue
    const refCh = ch.lastSeenChapter ?? ch.lastUpdatedChapter
    if (!isWithinChapterRange(refCh, input.chapterRange)) continue
    byName.set(name, {
      name,
      category: "character",
      weight: 40 + (ch.roleWeight ?? 0) + (ch.isProtagonist ? 50 : 0),
      source: "character_state",
      firstSeenChapter: refCh,
    })
  }

  for (const res of input.resources) {
    const name = res.item.trim()
    if (!name || byName.has(name)) continue
    if (!isWithinChapterRange(res.acquiredChapter, input.chapterRange)) continue
    byName.set(name, {
      name,
      category: "item",
      weight: 30 + res.transferHistory.length * 5,
      source: "resource_ledger",
      firstSeenChapter: res.acquiredChapter,
    })
  }

  return Array.from(byName.values()).sort(
    (a, b) => b.weight - a.weight || a.name.localeCompare(b.name),
  )
}

function resolveVolumeChapterRange(
  options: GenerateVolumeHandoffPackOptions,
  volumeNode: OutlineModelVolume | undefined,
): { start: number | null; end: number | null } {
  const chapters = volumeNode?.chapters.map((c) => c.chapter).filter((n) => Number.isInteger(n) && n >= 1) ?? []
  const minOutline = chapters.length > 0 ? Math.min(...chapters) : null
  const maxOutline = chapters.length > 0 ? Math.max(...chapters) : null
  return {
    start: options.chapterRangeStart ?? minOutline,
    end: options.chapterRangeEnd ?? maxOutline,
  }
}

function renderMarkdownBalancesSection(balances: readonly VolumeHandoffAccountBalance[]): string[] {
  const lines = [`## 一、期末多账户余额（全量 ${balances.length} 项）`, ""]
  if (balances.length === 0) return [...lines, "- （暂无记录）"]
  for (const acc of balances) {
    const unitStr = acc.unit ? ` ${acc.unit}` : ""
    const holderStr = acc.holder ? ` | 持有人：${acc.holder}` : ""
    lines.push(`- \`${acc.accountKey}\`: ${acc.closingBalance}${unitStr}${holderStr}（来源：${acc.source}）`)
  }
  return lines
}

function renderMarkdownCharactersSection(characters: readonly VolumeHandoffCharacterSnapshot[]): string[] {
  const lines = ["", `## 二、核心角色境界、状态与常驻槽位（全量 ${characters.length} 人）`, ""]
  if (characters.length === 0) return [...lines, "- （暂无角色状态快照）"]
  for (const ch of characters) {
    const realm = ch.cultivation ? `${ch.cultivation.realm}${ch.cultivation.stage ?? ""}` : "未标注"
    const slotNote = Object.keys(ch.permanentSlots).length > 0 ? ` | 槽位：${JSON.stringify(ch.permanentSlots)}` : ""
    const aliveNote = ch.isAlive ? "存活" : `已故(第${ch.deathChapter ?? "?"}章)`
    const roleTag = ch.isProtagonist ? " [主角]" : ""
    lines.push(`- **${ch.characterName}**${roleTag}：境界=${realm} | 状态=${ch.status || aliveNote} | 位置=${ch.currentLocation || "未知"}${slotNote}`)
  }
  return lines
}

function renderMarkdownForeshadowingSection(
  openForeshadowings: readonly VolumeHandoffOpenForeshadowing[],
  openThreads: readonly string[],
): string[] {
  const lines = ["", `## 三、未结案伏笔与长线（伏笔 ${openForeshadowings.length} 条 / 长线 ${openThreads.length} 条）`, ""]
  if (openForeshadowings.length === 0 && openThreads.length === 0) {
    return [...lines, "- （无未结案伏笔与长线）"]
  }
  for (const fs of openForeshadowings) {
    lines.push(`- [${fs.id}] **${fs.name}**（${fs.status}，埋于第 ${fs.plantedChapter} 章）：${fs.description}`)
  }
  for (const thread of openThreads) {
    lines.push(`- [未收束长线] ${thread}`)
  }
  return lines
}

function renderMarkdownLocksAndEntitiesSection(
  activeSecrecyLocks: readonly VolumeHandoffSecrecyLock[],
  introducedEntities: readonly VolumeHandoffIntroducedEntity[],
): string[] {
  const lines = ["", `## 四、活跃保密锁（全量 ${activeSecrecyLocks.length} 条）`, ""]
  if (activeSecrecyLocks.length === 0) {
    lines.push("- （无活跃保密锁）")
  } else {
    for (const lock of activeSecrecyLocks) {
      lines.push(`- [${lock.secretId}] **${lock.title}** | 知情者：${lock.holders.join("、")} | 禁知者：${lock.forbiddenWitnesses.join("、")} | 触发词：${lock.triggerLexemes.join("、")}`)
    }
  }
  lines.push("", `## 五、本卷高权重专名与实体（全量 ${introducedEntities.length} 项）`, "")
  if (introducedEntities.length === 0) {
    lines.push("- （暂无新增高权重实体）")
  } else {
    for (const ent of introducedEntities) {
      lines.push(`- **${ent.name}**（${ent.category}，权重 ${ent.weight}，来源 ${ent.source}）`)
    }
  }
  lines.push("")
  return lines
}

function renderVolumeHandoffMarkdown(pack: VolumeHandoffPack, volumeSummary?: string): string {
  const reconSummary = pack.ledgerReconciliation.ok
    ? "PASS"
    : `FAIL (${pack.ledgerReconciliation.errorCount} errors)`
  const headerLines = [
    `# 第 ${pack.volume} 卷跨卷交接包（${pack.volumeTitle}）`,
    "",
    `- **SchemaVersion**: ${pack.schemaVersion}`,
    `- **章节范围**: ${pack.chapterRange.start ?? "?"} ~ ${pack.chapterRange.end ?? "?"}`,
    `- **生成时间**: ${pack.generatedAt}`,
    `- **SHA-256**: \`${pack.sha256}\``,
    `- **复式平账核验**: ${reconSummary}（已核 ${pack.ledgerReconciliation.checkedChapters} 章）`,
    "",
    ...(volumeSummary?.trim() ? ["## 卷末总览", "", volumeSummary.trim(), ""] : []),
  ]
  return [
    ...headerLines,
    ...renderMarkdownBalancesSection(pack.accountBalances),
    ...renderMarkdownCharactersSection(pack.characterSnapshots),
    ...renderMarkdownForeshadowingSection(pack.openForeshadowings, pack.openThreads),
    ...renderMarkdownLocksAndEntitiesSection(pack.activeSecrecyLocks, pack.introducedEntities),
  ].join("\n")
}

function buildL1PromptAnchorBlock(pack: VolumeHandoffPack, checksumValid: boolean): string {
  const lines: string[] = [
    `[L1 跨卷硬交接锚点 · 第 ${pack.volume} 卷《${pack.volumeTitle}》 | sha256=${pack.sha256.slice(0, 12)} | checksum=${checksumValid ? "OK" : "MISMATCH"}]`,
    `- 复式平账状态：${pack.ledgerReconciliation.ok ? "PASS" : `FAIL(${pack.ledgerReconciliation.errorCount} errors)`}；期末账户 ${pack.accountBalances.length} 项`,
  ]
  if (pack.accountBalances.length > 0) {
    lines.push(
      `- 账户期末余额：${pack.accountBalances.map((b) => `${b.accountKey}=${b.closingBalance}${b.unit ?? ""}`).join("；")}`,
    )
  }
  if (pack.characterSnapshots.length > 0) {
    lines.push(
      `- 核心角色状态：${pack.characterSnapshots
        .map((c) => {
          const realm = c.cultivation ? `${c.cultivation.realm}${c.cultivation.stage ?? ""}` : c.status || "正常"
          return `${c.characterName}(${realm}@${c.currentLocation || "未知"})`
        })
        .join("；")}`,
    )
  }
  lines.push(`- 未结案伏笔：${pack.openForeshadowings.length} 条；活跃保密锁：${pack.activeSecrecyLocks.length} 条；高权重专名：${pack.introducedEntities.length} 项`)
  if (pack.activeSecrecyLocks.length > 0) {
    lines.push(
      `- 严守保密锁：${pack.activeSecrecyLocks.map((l) => `${l.title}[禁知:${l.forbiddenWitnesses.join("/")}]`).join("；")}`,
    )
  }
  if (pack.openForeshadowings.length > 0) {
    lines.push(
      `- 待回收伏笔：${pack.openForeshadowings.map((f) => `${f.name}(ch${f.plantedChapter})`).join("；")}`,
    )
  }
  return lines.join("\n")
}

/**
 * 生成并持久化零截断「跨卷交接包」至 `.novel/handoffs/vol-NN-handoff.{json,md}`。
 */
export async function generateVolumeHandoffPack(
  projectPath: string,
  options: GenerateVolumeHandoffPackOptions,
  deps: VolumeHandoffPackDeps = {},
): Promise<GenerateVolumeHandoffPackResult> {
  if (!Number.isInteger(options.volume) || options.volume < 1) {
    throw new Error(`generateVolumeHandoffPack: volume 必须是 >= 1 的整数（收到 ${String(options.volume)}）`)
  }
  const warnings: string[] = []
  const reader = deps.readFile ?? readFile
  const [
    outlineRes,
    characterStore,
    resourceStore,
    foreshadowingStore,
    secrecyStore,
    compass,
    canonicalTerms,
    accountState,
  ] = await Promise.all([
    safeLoadOptional(
      "loadOutlineModel",
      () => (deps.loadOutlineModel ?? loadOutlineModel)(projectPath),
      { model: null, migratedFrom: null } as OutlineModelLoadResult,
      warnings,
    ),
    safeLoadOptional(
      "loadCharacterStates",
      () => (deps.loadCharacterStates ?? loadCharacterStates)(projectPath),
      createEmptyCharacterStateStore(),
      warnings,
    ),
    safeLoadOptional(
      "loadResourceLedger",
      () => (deps.loadResourceLedger ?? loadResourceLedger)(projectPath),
      createEmptyResourceLedgerStore(),
      warnings,
    ),
    safeLoadOptional(
      "loadForeshadowingTracker",
      () => (deps.loadForeshadowingTracker ?? loadForeshadowingTracker)(projectPath),
      createEmptyForeshadowingStore(),
      warnings,
    ),
    safeLoadOptional(
      "loadSecrecyLocks",
      () => (deps.loadSecrecyLocks ?? loadSecrecyLocks)(projectPath),
      createEmptySecrecyLocksStore(),
      warnings,
    ),
    safeLoadOptional(
      "loadStoryCompass",
      () => (deps.loadStoryCompass ?? loadStoryCompass)(projectPath),
      createEmptyStoryCompass(""),
      warnings,
    ),
    safeLoadOptional(
      "loadCanonicalTerms",
      () => (deps.loadCanonicalTerms ?? loadCanonicalTerms)(projectPath),
      { version: "1.0", terms: [] } as CanonicalTermsStore,
      warnings,
    ),
    loadOptionalAccountState(projectPath, reader, warnings),
  ])

  const { reconciliation, balances, volumeNode } = collectVolumeReconciliationAndBalances(
    outlineRes.model,
    options.volume,
    accountState.balances,
    resourceStore.entries,
  )
  const chapterRange = resolveVolumeChapterRange(options, volumeNode)
  const characterSnapshots = buildCharacterSnapshots(
    characterStore.characters,
    accountState.permanentSlotsByCharacter,
  )
  const openForeshadowings = collectOpenForeshadowings(foreshadowingStore.items)
  const activeSecrecyLocks = collectActiveSecrecyLocks(secrecyStore.locks)
  const introducedEntities = collectIntroducedEntities({
    canonicalTerms,
    volumeNode,
    characters: characterStore.characters,
    resources: resourceStore.entries,
    chapterRange,
  })

  const generatedAt = (deps.now ?? (() => new Date().toISOString()))()
  const volumeTitle = options.volumeTitle?.trim() || volumeNode?.title?.trim() || `第${options.volume}卷`
  const payloadWithoutSha: Omit<VolumeHandoffPack, "sha256"> = {
    schemaVersion: VOLUME_HANDOFF_SCHEMA_VERSION,
    volume: options.volume,
    volumeTitle,
    chapterRange,
    generatedAt,
    accountBalances: balances,
    ledgerReconciliation: reconciliation,
    characterSnapshots,
    openForeshadowings,
    openThreads: [...compass.openThreads],
    activeSecrecyLocks,
    introducedEntities,
    warnings,
  }
  const sha256 = await computeHandoffDigest(payloadWithoutSha)
  const pack: VolumeHandoffPack = { ...payloadWithoutSha, sha256 }

  const root = normalizeRoot(projectPath)
  const handoffDir = `${root}/${VOLUME_HANDOFF_DIR}`
  const tag = formatVolumeTag(options.volume)
  const jsonPath = `${handoffDir}/${tag}-handoff.json`
  const markdownPath = `${handoffDir}/${tag}-handoff.md`

  await (deps.createDirectory ?? createDirectory)(handoffDir)
  const writer = deps.writeFileAtomic ?? writeFileAtomic
  await Promise.all([
    writer(jsonPath, JSON.stringify(pack, null, 2)),
    writer(markdownPath, renderVolumeHandoffMarkdown(pack, options.volumeSummary)),
  ])

  return {
    volume: options.volume,
    jsonPath,
    markdownPath,
    sha256,
    ledgerReconciliation: reconciliation,
    openForeshadowingCount: openForeshadowings.length,
    activeSecrecyLockCount: activeSecrecyLocks.length,
    pack,
  }
}

function parseHandoffVolumeNumber(fileName: string): number | null {
  const m = HANDOFF_JSON_NAME_RE.exec(fileName.trim())
  if (!m) return null
  const num = Number.parseInt(m[1]!, 10)
  return Number.isInteger(num) && num >= 1 ? num : null
}

/**
 * 读取上一卷（`targetVolume` 存在时选 `< targetVolume` 的最大卷）或最新交接包，
 * 并格式化为高优先级 L1 锚点区块。目录不存在或无匹配交接包时返回 `null`。
 */
export async function loadLatestVolumeHandoffPack(
  projectPath: string,
  targetVolume?: number,
  deps: Pick<VolumeHandoffPackDeps, "listDirectory" | "readFile"> = {},
): Promise<VolumeHandoffAnchor | null> {
  const root = normalizeRoot(projectPath)
  const handoffDir = `${root}/${VOLUME_HANDOFF_DIR}`
  const lister = deps.listDirectory ?? listDirectory
  let nodes: FileNode[]
  try {
    nodes = await lister(handoffDir, { maxDepth: 1 })
  } catch (err) {
    const detail = toErrorMessage(err)
    if (!MISSING_FILE_RE.test(detail)) {
      logger.warn("mcp:volume-handoff-pack", "listDirectory for handoffs skipped", {
        handoffDir,
        error: detail,
      })
    }
    return null
  }

  const candidates = nodes
    .map((node) => ({ node, volume: parseHandoffVolumeNumber(node.name) }))
    .filter((item): item is { node: FileNode; volume: number } => item.volume !== null)
    .filter((item) => (targetVolume !== undefined && targetVolume >= 1 ? item.volume < targetVolume : true))
    .sort((a, b) => b.volume - a.volume)

  const selected = candidates[0]
  if (!selected) return null

  const jsonPath = normalizePath(selected.node.path)
  const markdownPath = jsonPath.replace(/\.json$/i, ".md")
  const reader = deps.readFile ?? readFile
  let pack: VolumeHandoffPack
  try {
    const raw = await reader(jsonPath)
    pack = JSON.parse(raw) as VolumeHandoffPack
    if (!pack || typeof pack !== "object" || typeof pack.volume !== "number") {
      return null
    }
  } catch (err) {
    logger.warn("mcp:volume-handoff-pack", "failed to load volume handoff pack json", {
      jsonPath,
      error: toErrorMessage(err),
    })
    return null
  }

  const { sha256: recordedSha, ...withoutSha } = pack
  const recomputedSha = await computeHandoffDigest(withoutSha)
  const checksumValid = typeof recordedSha === "string" && recordedSha.toLowerCase() === recomputedSha.toLowerCase()

  return {
    volume: pack.volume,
    volumeTitle: pack.volumeTitle,
    jsonPath,
    markdownPath,
    sha256: recordedSha ?? recomputedSha,
    checksumValid,
    generatedAt: pack.generatedAt,
    accountBalanceCount: pack.accountBalances.length,
    characterSnapshotCount: pack.characterSnapshots.length,
    openForeshadowingCount: pack.openForeshadowings.length,
    openThreadCount: pack.openThreads.length,
    activeSecrecyLockCount: pack.activeSecrecyLocks.length,
    introducedEntityCount: pack.introducedEntities.length,
    ledgerReconciliationOk: pack.ledgerReconciliation.ok,
    promptBlock: buildL1PromptAnchorBlock(pack, checksumValid),
    pack,
  }
}
