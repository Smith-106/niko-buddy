// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * state-ledger-model.ts — 状态、物品与修炼进度台账纯推导与不可变编辑层（零 IO、零硬编码 CJK）。
 */

import type {
  CharacterCultivationProgress,
  CharacterState,
  CharacterStateStore,
  CultivationMilestone,
} from "@/lib/novel/character"
import { recordCultivationBreakthrough } from "@/lib/novel/character"
import type {
  ResourceEntry,
  ResourceLedgerStore,
  ResourceTransfer,
} from "@/lib/novel/memory"

export type StateLedgerTab = "characters" | "resources" | "cultivation"
export type CharacterVitalFilter = "all" | "alive" | "deceased"
export type ResourceTransferKind = "stock" | "gain" | "loss" | "transfer"

export interface CharacterLedgerRow {
  readonly character: CharacterState
  readonly isAlive: boolean
  readonly heldItems: readonly ResourceEntry[]
  readonly milestoneCount: number
  readonly latestChapter: number
}

export interface RealmBucket {
  readonly realm: string
  readonly count: number
  readonly characters: readonly string[]
}

export interface StateLedgerKpis {
  readonly totalCharacters: number
  readonly aliveCharacters: number
  readonly deceasedCharacters: number
  readonly totalItems: number
  readonly totalTransfers: number
  readonly trackedCultivators: number
  readonly discrepancyCount: number
}

export function isCharacterCurrentlyAlive(character: CharacterState): boolean {
  return character.isAlive === true || (character.isAlive !== false && character.deathChapter == null)
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

function stripGhostDeathChapter(state: CharacterState): CharacterState {
  if (state.isAlive === true && state.deathChapter != null) {
    const { deathChapter: _ghost, ...cleaned } = state
    return cleaned
  }
  return state
}

function normalizeCharacterState(raw: unknown): CharacterState | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const characterName = typeof r.characterName === "string" ? r.characterName : ""
  if (!characterName.trim()) return null
  const cult = r.cultivation && typeof r.cultivation === "object"
    ? (r.cultivation as Record<string, unknown>)
    : undefined
  const milestones = Array.isArray(cult?.milestones)
    ? cult.milestones.filter(
        (m): m is CultivationMilestone =>
          Boolean(m && typeof m === "object" && typeof (m as Record<string, unknown>).realm === "string"),
      )
    : []
  const normalizedCult: CharacterCultivationProgress | undefined = cult
    ? {
        ...(typeof cult.system === "string" ? { system: cult.system } : {}),
        realm: typeof cult.realm === "string" ? cult.realm : "",
        ...(typeof cult.stage === "string" ? { stage: cult.stage } : {}),
        ...(typeof cult.bottleneck === "string" ? { bottleneck: cult.bottleneck } : {}),
        ...(typeof cult.powerNote === "string" ? { powerNote: cult.powerNote } : {}),
        milestones,
      }
    : undefined

  const base = {
    ...(r as unknown as CharacterState),
    characterName,
    currentLocation: typeof r.currentLocation === "string" ? r.currentLocation : "",
    status: typeof r.status === "string" ? r.status : "",
    equipment: asStringArray(r.equipment),
    abilities: asStringArray(r.abilities),
    relationships:
      r.relationships && typeof r.relationships === "object" && !Array.isArray(r.relationships)
        ? (r.relationships as Record<string, string>)
        : {},
    lastUpdatedChapter: typeof r.lastUpdatedChapter === "number" && Number.isFinite(r.lastUpdatedChapter) ? r.lastUpdatedChapter : 0,
    ...(typeof r.lastSeenChapter === "number" && Number.isFinite(r.lastSeenChapter) ? { lastSeenChapter: r.lastSeenChapter } : {}),
    lastUpdatedAt: typeof r.lastUpdatedAt === "string" ? r.lastUpdatedAt : "",
    ...(normalizedCult ? { cultivation: normalizedCult } : {}),
  }
  return stripGhostDeathChapter(base)
}

export function normalizeCharacterStateStore(raw: unknown): CharacterStateStore {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const list = Array.isArray(obj.characters) ? obj.characters : []
  const characters = list.map(normalizeCharacterState).filter((c): c is CharacterState => c !== null)
  return {
    characters,
    lastUpdated: typeof obj.lastUpdated === "string" ? obj.lastUpdated : "",
  }
}

function normalizeResourceEntry(raw: unknown): ResourceEntry | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const item = typeof r.item === "string" ? r.item : ""
  if (!item.trim()) return null
  const transferHistory = Array.isArray(r.transferHistory)
    ? r.transferHistory.filter((tr): tr is ResourceTransfer => Boolean(tr && typeof tr === "object"))
    : []
  return {
    ...(r as unknown as ResourceEntry),
    item,
    currentHolder: typeof r.currentHolder === "string" ? r.currentHolder : "",
    acquiredChapter: typeof r.acquiredChapter === "number" && Number.isFinite(r.acquiredChapter) ? r.acquiredChapter : 1,
    transferHistory,
  }
}

export function normalizeResourceLedgerStore(raw: unknown): ResourceLedgerStore {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const rawEntries = Array.isArray(obj.entries)
    ? obj.entries
    : Array.isArray(obj.resources)
      ? obj.resources
      : []
  const entries = rawEntries.map(normalizeResourceEntry).filter((e): e is ResourceEntry => e !== null)
  return {
    entries,
    lastUpdated: typeof obj.lastUpdated === "string" ? obj.lastUpdated : "",
  }
}

export function buildCharacterLedgerRows(
  characters: readonly CharacterState[],
  resources: readonly ResourceEntry[],
): CharacterLedgerRow[] {
  const safeChars = Array.isArray(characters) ? characters : []
  const safeResources = Array.isArray(resources) ? resources : []
  const byHolder = new Map<string, ResourceEntry[]>()
  for (const entry of safeResources) {
    const holder = typeof entry?.currentHolder === "string" ? entry.currentHolder.trim() : ""
    if (!holder) continue
    const list = byHolder.get(holder)
    if (list) list.push(entry)
    else byHolder.set(holder, [entry])
  }

  return safeChars.map((character) => {
    const nameKey = typeof character.characterName === "string" ? character.characterName.trim() : ""
    const heldItems = byHolder.get(nameKey) ?? []
    const latestChapter = Math.max(
      character.lastUpdatedChapter || 0,
      character.lastSeenChapter || 0,
    )
    return {
      character,
      isAlive: isCharacterCurrentlyAlive(character),
      heldItems,
      milestoneCount: Array.isArray(character.cultivation?.milestones) ? character.cultivation.milestones.length : 0,
      latestChapter,
    }
  })
}

export function filterCharacterLedgerRows(
  rows: readonly CharacterLedgerRow[],
  vitalFilter: CharacterVitalFilter,
  query: string,
): CharacterLedgerRow[] {
  const safeRows = Array.isArray(rows) ? rows : []
  const needle = query.trim().toLowerCase()
  return safeRows.filter((row) => {
    if (vitalFilter === "alive" && !row.isAlive) return false
    if (vitalFilter === "deceased" && row.isAlive) return false
    if (!needle) return true
    const c = row.character
    const haystack = [
      c.characterName ?? "",
      c.currentLocation ?? "",
      c.status ?? "",
      c.cultivation?.realm ?? "",
      c.cultivation?.stage ?? "",
      ...(Array.isArray(c.equipment) ? c.equipment : []),
      ...(Array.isArray(c.abilities) ? c.abilities : []),
      ...(Array.isArray(row.heldItems) ? row.heldItems.map((item: ResourceEntry) => item.item ?? "") : []),
    ]
      .join(" ")
      .toLowerCase()
    return haystack.includes(needle)
  })
}

export function filterResourceEntries(
  entries: readonly ResourceEntry[],
  holderFilter: string | null,
  query: string,
): ResourceEntry[] {
  const safeEntries = Array.isArray(entries) ? entries : []
  const needle = query.trim().toLowerCase()
  return safeEntries.filter((entry) => {
    const holder = typeof entry.currentHolder === "string" ? entry.currentHolder.trim() : ""
    if (holderFilter && holder !== holderFilter) return false
    if (!needle) return true
    const history = Array.isArray(entry.transferHistory) ? entry.transferHistory : []
    const haystack = [
      entry.item ?? "",
      holder,
      entry.transferredFrom ?? "",
      entry.unit ?? "",
      ...history.flatMap((tr: ResourceTransfer) => [tr.fromHolder ?? "", tr.toHolder ?? "", tr.evidence ?? ""]),
    ]
      .join(" ")
      .toLowerCase()
    return haystack.includes(needle)
  })
}

export function buildRealmDistribution(characters: readonly CharacterState[]): RealmBucket[] {
  const safeChars = Array.isArray(characters) ? characters : []
  const map = new Map<string, string[]>()
  for (const c of safeChars) {
    const realm = c.cultivation?.realm?.trim()
    if (!realm) continue
    const list = map.get(realm)
    if (list) list.push(c.characterName)
    else map.set(realm, [c.characterName])
  }
  return Array.from(map.entries())
    .map(([realm, names]) => ({ realm, count: names.length, characters: names }))
    .sort((a, b) => b.count - a.count || a.realm.localeCompare(b.realm))
}

export function computeStateLedgerKpis(
  characters: readonly CharacterState[],
  resources: readonly ResourceEntry[],
  discrepancyCount: number,
): StateLedgerKpis {
  const safeChars = Array.isArray(characters) ? characters : []
  const safeResources = Array.isArray(resources) ? resources : []
  let aliveCharacters = 0
  let trackedCultivators = 0
  for (const c of safeChars) {
    if (isCharacterCurrentlyAlive(c)) aliveCharacters += 1
    if (c.cultivation?.realm?.trim() || (c.cultivation?.milestones?.length ?? 0) > 0) {
      trackedCultivators += 1
    }
  }
  let totalTransfers = 0
  for (const entry of safeResources) {
    totalTransfers += Array.isArray(entry.transferHistory) ? entry.transferHistory.length : 0
  }
  return {
    totalCharacters: safeChars.length,
    aliveCharacters,
    deceasedCharacters: safeChars.length - aliveCharacters,
    totalItems: safeResources.length,
    totalTransfers,
    trackedCultivators,
    discrepancyCount,
  }
}

export function splitCsvTokens(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,;\n\u3001\uff0c\uff1b]+/u)
        .map((token) => token.trim())
        .filter(Boolean),
    ),
  )
}

export interface CharacterEditPayload {
  readonly characterName: string
  readonly currentLocation: string
  readonly status: string
  readonly equipment: readonly string[]
  readonly abilities: readonly string[]
  readonly isAlive: boolean
  readonly deathChapter?: number
  readonly lastUpdatedChapter: number
  readonly cultivation?: CharacterCultivationProgress
}

export function upsertCharacterInStore(
  store: CharacterStateStore,
  payload: CharacterEditPayload,
  nowIso: string,
): CharacterStateStore {
  const cleanName = payload.characterName.trim()
  if (!cleanName) return store
  const idx = store.characters.findIndex((c) => c.characterName === cleanName)
  const existing = idx >= 0 ? store.characters[idx] : undefined
  const chapter = Math.max(1, Math.floor(payload.lastUpdatedChapter || 1))
  const nextChar: CharacterState = {
    characterName: cleanName,
    currentLocation: payload.currentLocation.trim(),
    status: payload.status.trim(),
    equipment: [...payload.equipment],
    abilities: [...payload.abilities],
    relationships: existing?.relationships ? { ...existing.relationships } : {},
    lastUpdatedChapter: chapter,
    lastSeenChapter: Math.max(existing?.lastSeenChapter ?? 0, chapter),
    lastUpdatedAt: nowIso,
    ...(existing?.emotion ? { emotion: existing.emotion } : {}),
    isAlive: payload.isAlive,
    ...(!payload.isAlive && payload.deathChapter && payload.deathChapter > 0
      ? { deathChapter: Math.floor(payload.deathChapter) }
      : {}),
    ...(payload.cultivation?.realm?.trim() ? { cultivation: payload.cultivation } : existing?.cultivation ? { cultivation: existing.cultivation } : {}),
  }

  const nextCharacters =
    idx >= 0
      ? store.characters.map((c, i) => (i === idx ? nextChar : c))
      : [...store.characters, nextChar]
  return { characters: nextCharacters, lastUpdated: nowIso }
}

export function applyBreakthroughInStore(
  store: CharacterStateStore,
  characterName: string,
  milestone: CultivationMilestone,
  system: string,
  bottleneck: string,
  powerNote: string,
  nowIso: string,
): CharacterStateStore {
  const nextCharacters = store.characters.map((c) => {
    if (c.characterName !== characterName) return c
    const updated = recordCultivationBreakthrough(c, milestone, nowIso)
    const prevCult = updated.cultivation
    if (!prevCult) return updated
    return {
      ...updated,
      cultivation: {
        ...prevCult,
        ...(system.trim() ? { system: system.trim() } : { system: undefined }),
        ...(bottleneck.trim() ? { bottleneck: bottleneck.trim() } : { bottleneck: undefined }),
        ...(powerNote.trim() ? { powerNote: powerNote.trim() } : { powerNote: undefined }),
      },
    }
  })
  return { characters: nextCharacters, lastUpdated: nowIso }
}

export interface NewResourceTransferPayload {
  readonly item: string
  readonly chapter: number
  readonly fromHolder: string
  readonly toHolder: string
  readonly kind: ResourceTransferKind
  readonly delta?: number
  readonly unit?: string
  readonly stockBalance?: number
  readonly evidence?: string
}

function findMatchingResourceEntryIndex(
  entries: readonly ResourceEntry[],
  item: string,
  kind: ResourceTransferKind,
  fromHolder: string,
  toHolder: string,
): number {
  const byHolder = (holder: string) =>
    holder ? entries.findIndex((e) => e.item === item && e.currentHolder === holder) : -1

  if (kind === "transfer" || kind === "loss") {
    const fromIdx = byHolder(fromHolder)
    if (fromIdx >= 0) return fromIdx
    const toIdx = byHolder(toHolder)
    if (toIdx >= 0) return toIdx
    const sameItem = entries.filter((e) => e.item === item)
    return sameItem.length === 1 ? entries.indexOf(sameItem[0]) : -1
  }

  // gain / stock：按接收持有者匹配（对齐 resource-ledger.ts `holder|item` 键，防止多持有者同名物品串改）
  if (toHolder) return byHolder(toHolder)
  const unownedIdx = entries.findIndex((e) => e.item === item && !e.currentHolder)
  if (unownedIdx >= 0) return unownedIdx
  const sameItem = entries.filter((e) => e.item === item)
  return sameItem.length === 1 ? entries.indexOf(sameItem[0]) : -1
}

export function recordResourceEventInStore(
  store: ResourceLedgerStore,
  payload: NewResourceTransferPayload,
  nowIso: string,
): ResourceLedgerStore {
  const cleanItem = payload.item.trim()
  if (!cleanItem) return store
  const chapter = Math.max(1, Math.floor(payload.chapter || 1))
  const cleanFrom = payload.fromHolder.trim()
  const cleanTo = payload.toHolder.trim()
  const cleanUnit = payload.unit?.trim() || undefined
  const cleanEvidence = payload.evidence?.trim() || undefined
  const hasNumericDelta = payload.delta !== undefined && Number.isFinite(payload.delta)
  // 遵循 resource-ledger.ts:36 有符号 delta 契约：gain 为 +N，loss 为 -N；transfer 不改总量
  const signedDelta =
    hasNumericDelta && payload.kind === "gain"
      ? Math.abs(payload.delta as number)
      : hasNumericDelta && payload.kind === "loss"
        ? -Math.abs(payload.delta as number)
        : undefined

  const transfer: ResourceTransfer = {
    fromChapter: chapter,
    fromHolder: cleanFrom,
    toHolder: cleanTo,
    kind: payload.kind,
    ...(signedDelta !== undefined ? { delta: signedDelta } : {}),
    ...(cleanUnit ? { unit: cleanUnit } : {}),
    ...(payload.kind === "stock" && payload.stockBalance !== undefined ? { stockBalance: payload.stockBalance } : {}),
    ...(cleanEvidence ? { evidence: cleanEvidence } : {}),
  }

  const idx = findMatchingResourceEntryIndex(store.entries, cleanItem, payload.kind, cleanFrom, cleanTo)
  if (idx < 0) {
    const initialBalance =
      payload.kind === "stock" ? payload.stockBalance : signedDelta
    const created: ResourceEntry = {
      item: cleanItem,
      currentHolder: cleanTo || cleanFrom,
      acquiredChapter: chapter,
      ...(cleanFrom ? { transferredFrom: cleanFrom } : {}),
      transferHistory: [transfer],
      ...(cleanUnit ? { unit: cleanUnit } : {}),
      ...(initialBalance !== undefined ? { currentBalance: initialBalance } : {}),
      lastAuditedChapter: chapter,
    }
    return { entries: [...store.entries, created], lastUpdated: nowIso }
  }

  const nextEntries = store.entries.map((entry, i) => {
    if (i !== idx) return entry
    const nextHistory = [...entry.transferHistory, transfer].sort((a, b) => a.fromChapter - b.fromChapter)
    let nextBalance = entry.currentBalance
    if (payload.kind === "stock" && payload.stockBalance !== undefined) {
      nextBalance = payload.stockBalance
    } else if (signedDelta !== undefined) {
      nextBalance = (entry.currentBalance ?? 0) + signedDelta
    }
    const nextHolder =
      payload.kind === "transfer"
        ? cleanTo || entry.currentHolder
        : cleanTo || entry.currentHolder
    return {
      ...entry,
      currentHolder: nextHolder,
      ...(cleanFrom ? { transferredFrom: cleanFrom } : {}),
      ...(cleanUnit ? { unit: cleanUnit } : {}),
      ...(nextBalance !== undefined ? { currentBalance: nextBalance } : {}),
      lastAuditedChapter: Math.max(entry.lastAuditedChapter ?? 0, chapter),
      transferHistory: nextHistory,
    }
  })

  return { entries: nextEntries, lastUpdated: nowIso }
}
