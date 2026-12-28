// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issue #69：规划与长篇台账域扩展处理器——情感弧线与物品资源台账 MCP 写入。
 *
 * 独立拆出以控制 `main-control-steward-planning.ts` 单文件体积；
 * 所有写入均在 `withProjectLock` 内完成，落盘时自动标记 `source: "mcp"`，
 * 配合 `preserveManualEmotionalArcOverlay` / `preserveManualResourceLedgerOverlay`
 * 防止后续投影重建覆写人工/MCP 补录数据。
 */

import { normalizePath } from "@/lib/path-utils"
import { withProjectLock } from "../novel-locks"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"
import { tryStewardBumpDataVersion } from "./main-control-steward-policy"
import type { EmotionalArcBeat } from "../planning/emotional-arcs"
import type { ResourceEntry, ResourceTransfer } from "../memory/resource-ledger"

export interface LedgerHandlerDeps {
  bumpDataVersion?: () => void
}

function asNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value)
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed)
  }
  return undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean)
}

function normalizeEmotionBeatInput(raw: Record<string, unknown>, idx: number): EmotionalArcBeat {
  const character = asNonEmptyString(raw.character ?? raw.characterName)
  if (!character) {
    throw new Error(`beats[${idx}]: 缺少非空 character（角色名）`)
  }
  const chapterNumber = asPositiveInt(raw.chapterNumber)
  if (!chapterNumber) {
    throw new Error(`beats[${idx}]: 缺少正整数 chapterNumber`)
  }
  const emotion = asNonEmptyString(raw.emotion ?? raw.arcChange)
  if (!emotion) {
    throw new Error(`beats[${idx}]: 缺少非空 emotion（情绪/弧线变化标签）`)
  }
  const rawIntensity = asFiniteNumber(raw.intensity)
  const intensity =
    rawIntensity === undefined ? 0 : Math.max(0, Math.min(1, rawIntensity))
  const trigger = asNonEmptyString(raw.trigger)
  const notes = asNonEmptyString(raw.notes)
  return {
    character,
    chapterNumber,
    emotion,
    intensity,
    trigger,
    notes,
    source: "mcp",
  }
}

/** 增量 upsert 单条或批量情感弧线节拍（`.novel/emotional-arcs.json`）。 */
export async function handleUpsertEmotionalArc(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: LedgerHandlerDeps,
): Promise<string> {
  const rawList: Record<string, unknown>[] = Array.isArray(params.beats)
    ? params.beats.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object" && !Array.isArray(item)),
      )
    : [params]
  if (rawList.length === 0) {
    return "错误：upsert_emotional_arc 需要至少 1 条情感弧线节拍（单条参数或非空 beats 数组）。"
  }
  if (rawList.length > 100) {
    return "错误：upsert_emotional_arc 单次最多写入 100 条节拍。"
  }
  const incoming = rawList.map((item, idx) => normalizeEmotionBeatInput(item, idx))
  const pp = normalizePath(projectPath)
  const { loadEmotionalArcs, saveEmotionalArcs } = await import("../planning/emotional-arcs")

  const summary = await withProjectLock(pp, async () => {
    const store = await loadEmotionalArcs(pp)
    let created = 0
    let updated = 0
    for (const beat of incoming) {
      const existing = store.beats.find(
        (b) => b.character === beat.character && b.chapterNumber === beat.chapterNumber,
      )
      if (existing) {
        existing.emotion = beat.emotion
        existing.intensity = beat.intensity
        if (beat.trigger || params.trigger !== undefined) existing.trigger = beat.trigger
        if (beat.notes || params.notes !== undefined) existing.notes = beat.notes
        existing.source = "mcp"
        updated++
      } else {
        store.beats.push(beat)
        created++
      }
    }
    store.beats.sort(
      (a, b) => a.chapterNumber - b.chapterNumber || a.character.localeCompare(b.character),
    )
    store.lastUpdated = new Date().toISOString()
    await saveEmotionalArcs(pp, store)
    return {
      ok: true,
      action: "upsert_emotional_arc",
      created,
      updated,
      totalBeats: store.beats.length,
      beats: incoming,
    }
  })

  tryStewardBumpDataVersion("steward-planning", deps?.bumpDataVersion)
  return formatMainControlMcpOutput(summary)
}

const VALID_TRANSFER_KINDS = new Set<NonNullable<ResourceTransfer["kind"]>>([
  "stock",
  "gain",
  "loss",
  "transfer",
])

interface NormalizedResourceInput {
  item: string
  currentHolder?: string
  acquiredChapter?: number
  transferredFrom?: string
  unit?: string
  currentBalance?: number
  lastAuditedChapter?: number
  canonicalKey?: string
  aliases?: string[]
  transfer?: ResourceTransfer
}

function normalizeResourceTransfer(
  rawTransfer: unknown,
  idx: number,
  fallbackChapter: number | undefined,
  fallbackUnit: string | undefined,
  fallbackHolder: string | undefined,
): ResourceTransfer | undefined {
  if (!rawTransfer || typeof rawTransfer !== "object" || Array.isArray(rawTransfer)) {
    return undefined
  }
  const tr = rawTransfer as Record<string, unknown>
  const fromChapter = asPositiveInt(tr.fromChapter ?? tr.chapterNumber ?? fallbackChapter)
  if (!fromChapter) {
    throw new Error(`entries[${idx}].transfer: 缺少正整数 fromChapter`)
  }
  const kindRaw = asNonEmptyString(tr.kind)
  const kind = VALID_TRANSFER_KINDS.has(kindRaw as NonNullable<ResourceTransfer["kind"]>)
    ? (kindRaw as NonNullable<ResourceTransfer["kind"]>)
    : undefined
  const delta = asFiniteNumber(tr.delta)
  const stockBalance = asFiniteNumber(tr.stockBalance)
  const trUnit = asNonEmptyString(tr.unit) || fallbackUnit
  const evidence = asNonEmptyString(tr.evidence) || undefined
  return {
    fromChapter,
    fromHolder: asNonEmptyString(tr.fromHolder),
    toHolder: asNonEmptyString(tr.toHolder ?? fallbackHolder),
    ...(delta !== undefined ? { delta } : {}),
    ...(trUnit ? { unit: trUnit } : {}),
    ...(kind ? { kind } : {}),
    ...(stockBalance !== undefined ? { stockBalance } : {}),
    ...(evidence ? { evidence } : {}),
  }
}

function normalizeResourceInput(
  raw: Record<string, unknown>,
  idx: number,
): NormalizedResourceInput {
  const item = asNonEmptyString(raw.item ?? raw.itemName)
  if (!item) {
    throw new Error(`entries[${idx}]: 缺少非空 item（物品/资源名）`)
  }
  const currentHolder =
    raw.currentHolder !== undefined ? asNonEmptyString(raw.currentHolder) : undefined
  const acquiredChapter = asPositiveInt(raw.acquiredChapter ?? raw.chapterNumber)
  const unit = asNonEmptyString(raw.unit) || undefined
  const transfer = normalizeResourceTransfer(
    raw.transfer,
    idx,
    acquiredChapter,
    unit,
    currentHolder,
  )
  const result: NormalizedResourceInput = { item }
  if (currentHolder !== undefined) result.currentHolder = currentHolder
  if (acquiredChapter !== undefined) result.acquiredChapter = acquiredChapter
  const transferredFrom = asNonEmptyString(raw.transferredFrom)
  if (transferredFrom) result.transferredFrom = transferredFrom
  if (unit) result.unit = unit
  const currentBalance = asFiniteNumber(raw.currentBalance)
  if (currentBalance !== undefined) result.currentBalance = currentBalance
  const lastAuditedChapter = asPositiveInt(raw.lastAuditedChapter)
  if (lastAuditedChapter !== undefined) result.lastAuditedChapter = lastAuditedChapter
  const canonicalKey = asNonEmptyString(raw.canonicalKey)
  if (canonicalKey) result.canonicalKey = canonicalKey
  if (raw.aliases !== undefined) result.aliases = asStringArray(raw.aliases)
  if (transfer) result.transfer = transfer
  return result
}

function appendTransferDedupe(history: ResourceTransfer[], transfer: ResourceTransfer): void {
  const sig = `${transfer.fromChapter}|${transfer.fromHolder}|${transfer.toHolder}|${transfer.kind ?? ""}|${transfer.delta ?? ""}|${transfer.stockBalance ?? ""}|${transfer.unit ?? ""}`
  const exists = history.some(
    (tr) =>
      `${tr.fromChapter}|${tr.fromHolder}|${tr.toHolder}|${tr.kind ?? ""}|${tr.delta ?? ""}|${tr.stockBalance ?? ""}|${tr.unit ?? ""}` ===
      sig,
  )
  if (!exists) {
    history.push(transfer)
    history.sort((a, b) => a.fromChapter - b.fromChapter)
  }
}

function createResourceEntryFromInput(input: NormalizedResourceInput): ResourceEntry {
  const entry: ResourceEntry = {
    item: input.item,
    source: "mcp",
    currentHolder: input.currentHolder ?? input.transfer?.toHolder ?? "",
    acquiredChapter: input.acquiredChapter ?? input.transfer?.fromChapter ?? 1,
    transferHistory: [],
  }
  if (input.transferredFrom) entry.transferredFrom = input.transferredFrom
  if (input.unit) entry.unit = input.unit
  if (input.currentBalance !== undefined) entry.currentBalance = input.currentBalance
  if (input.lastAuditedChapter !== undefined) entry.lastAuditedChapter = input.lastAuditedChapter
  if (input.canonicalKey) entry.canonicalKey = input.canonicalKey
  if (input.aliases && input.aliases.length > 0) entry.aliases = input.aliases
  if (input.transfer) appendTransferDedupe(entry.transferHistory, input.transfer)
  return entry
}

function mergeResourceEntryMetadata(entry: ResourceEntry, input: NormalizedResourceInput): void {
  if (input.acquiredChapter !== undefined && input.acquiredChapter < entry.acquiredChapter) {
    entry.acquiredChapter = input.acquiredChapter
  }
  if (input.transferredFrom) entry.transferredFrom = input.transferredFrom
  if (input.unit) entry.unit = input.unit
  if (input.currentBalance !== undefined) entry.currentBalance = input.currentBalance
  if (input.lastAuditedChapter !== undefined) entry.lastAuditedChapter = input.lastAuditedChapter
  if (input.canonicalKey) entry.canonicalKey = input.canonicalKey
  if (input.aliases && input.aliases.length > 0) {
    entry.aliases = Array.from(new Set([...(entry.aliases ?? []), ...input.aliases]))
  }
}

function updateResourceEntryFromInput(entry: ResourceEntry, input: NormalizedResourceInput): void {
  entry.source = "mcp"
  if (input.currentHolder !== undefined && input.currentHolder !== entry.currentHolder) {
    const prev = entry.currentHolder
    entry.currentHolder = input.currentHolder
    if (!input.transfer && input.acquiredChapter) {
      appendTransferDedupe(entry.transferHistory, {
        fromChapter: input.acquiredChapter,
        fromHolder: prev,
        toHolder: input.currentHolder,
        kind: "transfer",
      })
    }
  }
  mergeResourceEntryMetadata(entry, input)
  if (!input.transfer) return
  appendTransferDedupe(entry.transferHistory, input.transfer)
  if (input.transfer.toHolder && input.currentHolder === undefined) {
    entry.currentHolder = input.transfer.toHolder
  }
  if (input.transfer.stockBalance !== undefined && input.currentBalance === undefined) {
    entry.currentBalance = input.transfer.stockBalance
  }
}

/** 增量 upsert 单条或批量物品资源台账（`.novel/resource-ledger.json`）。 */
export async function handleUpsertResourceLedger(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: LedgerHandlerDeps,
): Promise<string> {
  const rawList: Record<string, unknown>[] = Array.isArray(params.entries)
    ? params.entries.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object" && !Array.isArray(item)),
      )
    : [params]
  if (rawList.length === 0) {
    return "错误：upsert_resource_ledger 需要至少 1 条资源条目（单条参数或非空 entries 数组）。"
  }
  if (rawList.length > 100) {
    return "错误：upsert_resource_ledger 单次最多写入 100 条资源台账。"
  }
  const incoming = rawList.map((item, idx) => normalizeResourceInput(item, idx))
  const pp = normalizePath(projectPath)
  const { loadResourceLedger, saveResourceLedger } = await import("../memory/resource-ledger")

  const summary = await withProjectLock(pp, async () => {
    const store = await loadResourceLedger(pp)
    let created = 0
    let updated = 0
    const touchedItems: ResourceEntry[] = []

    for (const input of incoming) {
      const existing = store.entries.find(
        (e) =>
          e.item.trim() === input.item
          || (input.canonicalKey && e.canonicalKey === input.canonicalKey),
      )
      if (!existing) {
        const createdEntry = createResourceEntryFromInput(input)
        store.entries.push(createdEntry)
        touchedItems.push(createdEntry)
        created++
      } else {
        updateResourceEntryFromInput(existing, input)
        touchedItems.push(existing)
        updated++
      }
    }

    store.lastUpdated = new Date().toISOString()
    await saveResourceLedger(pp, store)
    return {
      ok: true,
      action: "upsert_resource_ledger",
      created,
      updated,
      totalEntries: store.entries.length,
      entries: touchedItems,
    }
  })

  tryStewardBumpDataVersion("steward-planning", deps?.bumpDataVersion)
  return formatMainControlMcpOutput(summary)
}
