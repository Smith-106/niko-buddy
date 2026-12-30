// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * build-world-snapshot.ts — 真·时间轴世界状态回放与跨章 Diff 纯函数引擎（#144 能力一）。
 *
 * 单向只读消费者边界：
 * - 聚合既有 `sliceCharacterStateStoreAsOf` / `sliceResourceLedgerAsOf` 切片与伏笔按章投影；
 * - 严禁被 `canon/**`、`character-state*`、`resource-ledger*` 反向导入，严禁导入 `canon/**`；
 * - 显式透传 `truncatedCharacters` 裁剪警示，绝不伪造早期历史；
 * - 非 head 历史回放态显式暴露 `isReadOnlyReplay = true`，供宿主锁定编辑/保存按钮防止覆写 head。
 */

import type {
  CharacterCultivationProgress,
  CharacterState,
  CharacterStateStore,
} from "../character/character-state"
import { sliceCharacterStateStoreAsOf } from "../character/character-state-slice"
import type { ResourceEntry, ResourceLedgerStore } from "../memory/resource-ledger"
import {
  normalizeResourceCanonicalKey,
  sliceResourceLedgerAsOf,
} from "../memory/resource-ledger-slice"
import type {
  Foreshadowing,
  ForeshadowingStatus,
  ForeshadowingStore,
} from "../planning/foreshadowing-tracker"

export interface WorldChapterRange {
  readonly minChapter: number
  readonly headChapter: number
  readonly availableChapters: readonly number[]
}

export interface BuildWorldSnapshotInput {
  readonly characterStore?: CharacterStateStore | null
  readonly resourceStore?: ResourceLedgerStore | null
  readonly foreshadowingStore?: ForeshadowingStore | null
  /** 目标回放截止章号；缺省表示主线最新 head。 */
  readonly asOfChapter?: number
  /** 可选显式主线最新章号；缺省时由已加载数据自动推导（至少为 1）。 */
  readonly headChapter?: number
  /** 是否按 canonicalKey 归并资源条目（透传给 sliceResourceLedgerAsOf，默认 true）。 */
  readonly dedupeCanonicalResources?: boolean
}

export interface WorldSnapshotMetrics {
  readonly totalCharacters: number
  readonly aliveCharacters: number
  readonly deceasedCharacters: number
  readonly totalResources: number
  readonly activeForeshadowings: number
  readonly resolvedForeshadowings: number
  readonly abandonedForeshadowings: number
  readonly totalForeshadowings: number
  readonly filteredFutureCharacters: number
  readonly filteredFutureResources: number
  readonly filteredFutureForeshadowings: number
  readonly truncatedCharacterCount: number
}

export interface WorldSnapshotAsOf {
  /** 本次快照对应的有效章号（正整数）。 */
  readonly asOfChapter: number
  /** 主线最新章号（正整数）。 */
  readonly headChapter: number
  /** 非 head 历史回放态为 true，供宿主锁定编辑/保存按钮防止覆写 head。 */
  readonly isReadOnlyReplay: boolean
  /** 截止 asOfChapter 的只读角色状态快照库（防御性深拷贝，不可变）。 */
  readonly characterStore: CharacterStateStore
  /** 截止 asOfChapter 的只读资源账本快照库（防御性深拷贝，不可变）。 */
  readonly resourceStore: ResourceLedgerStore
  /** 截止 asOfChapter 的只读伏笔状态快照库（防御性深拷贝，不可变）。 */
  readonly foreshadowingStore: ForeshadowingStore
  /** 显式透传命中已裁剪历史滑窗的角色名（绝不静默伪造早期历史）。 */
  readonly truncatedCharacters: readonly string[]
  /** 实体与未来态过滤指标汇总。 */
  readonly metrics: WorldSnapshotMetrics
}

export type WorldDiffChangeKind = "added" | "removed" | "changed"

export interface WorldFieldChange {
  readonly field: string
  readonly before: string
  readonly after: string
}

export interface CharacterSnapshotDiffEntry {
  readonly characterName: string
  readonly kind: WorldDiffChangeKind
  readonly changes: readonly WorldFieldChange[]
  readonly before?: CharacterState
  readonly after?: CharacterState
}

export interface ResourceSnapshotDiffEntry {
  readonly canonicalKey: string
  readonly item: string
  readonly kind: WorldDiffChangeKind
  readonly changes: readonly WorldFieldChange[]
  readonly before?: ResourceEntry
  readonly after?: ResourceEntry
}

export interface ForeshadowingSnapshotDiffEntry {
  readonly id: string
  readonly name: string
  readonly kind: WorldDiffChangeKind
  readonly statusBefore?: ForeshadowingStatus
  readonly statusAfter?: ForeshadowingStatus
  readonly changes: readonly WorldFieldChange[]
  readonly before?: Foreshadowing
  readonly after?: Foreshadowing
}

export interface WorldSnapshotDiffSummary {
  readonly characterAdded: number
  readonly characterRemoved: number
  readonly characterChanged: number
  readonly resourceAdded: number
  readonly resourceRemoved: number
  readonly resourceChanged: number
  readonly foreshadowingAdded: number
  readonly foreshadowingRemoved: number
  readonly foreshadowingChanged: number
  readonly totalChanges: number
}

export interface WorldSnapshotDiff {
  readonly fromChapter: number
  readonly toChapter: number
  readonly characters: readonly CharacterSnapshotDiffEntry[]
  readonly resources: readonly ResourceSnapshotDiffEntry[]
  readonly foreshadowings: readonly ForeshadowingSnapshotDiffEntry[]
  readonly truncatedCharactersFrom: readonly string[]
  readonly truncatedCharactersTo: readonly string[]
  readonly truncatedCharactersUnion: readonly string[]
  readonly summary: WorldSnapshotDiffSummary
}

function toPositiveChapter(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null
  const floored = Math.floor(value)
  return floored >= 1 ? floored : null
}

function recordChapter(target: Set<number>, value: unknown): void {
  const ch = toPositiveChapter(value)
  if (ch !== null) target.add(ch)
}

function collectCharacterChapters(
  store: CharacterStateStore | null | undefined,
  chapters: Set<number>,
): void {
  if (!store?.characters) return
  for (const ch of store.characters) {
    recordChapter(chapters, ch.lastUpdatedChapter)
    recordChapter(chapters, ch.lastSeenChapter)
    recordChapter(chapters, ch.deathChapter)
    if (ch.chapterSnapshots) {
      for (const snap of Object.values(ch.chapterSnapshots)) {
        recordChapter(chapters, snap.chapterNumber)
      }
    }
    if (ch.cultivation?.milestones) {
      for (const milestone of ch.cultivation.milestones) {
        recordChapter(chapters, milestone.chapter)
      }
    }
  }
}

function collectResourceChapters(
  store: ResourceLedgerStore | null | undefined,
  chapters: Set<number>,
): void {
  if (!store?.entries) return
  for (const entry of store.entries) {
    recordChapter(chapters, entry.acquiredChapter)
    recordChapter(chapters, entry.lastAuditedChapter)
    for (const tr of entry.transferHistory ?? []) {
      recordChapter(chapters, tr.fromChapter)
    }
    if (entry.chapterBalances) {
      for (const snap of Object.values(entry.chapterBalances)) {
        recordChapter(chapters, snap.chapterNumber)
      }
    }
  }
}

function collectForeshadowingChapters(
  store: ForeshadowingStore | null | undefined,
  chapters: Set<number>,
): void {
  if (!store?.items) return
  for (const item of store.items) {
    recordChapter(chapters, item.plantedChapter)
    recordChapter(chapters, item.resolvedChapter)
    for (const ch of item.advancedChapters ?? []) {
      recordChapter(chapters, ch)
    }
  }
}

/**
 * 从已加载的角色、资源与伏笔数据推导合法时间轴章号范围（至少包含第 1 章）。
 */
export function deriveWorldChapterRange(
  input: Pick<
    BuildWorldSnapshotInput,
    "characterStore" | "resourceStore" | "foreshadowingStore" | "headChapter"
  >,
): WorldChapterRange {
  const chapters = new Set<number>()
  collectCharacterChapters(input.characterStore, chapters)
  collectResourceChapters(input.resourceStore, chapters)
  collectForeshadowingChapters(input.foreshadowingStore, chapters)

  const explicitHead = toPositiveChapter(input.headChapter)
  if (explicitHead !== null) chapters.add(explicitHead)

  if (chapters.size === 0) {
    return { minChapter: 1, headChapter: 1, availableChapters: [1] }
  }

  const sorted = Array.from(chapters).sort((a, b) => a - b)
  const minChapter = sorted[0] ?? 1
  const derivedMax = sorted[sorted.length - 1] ?? 1
  const headChapter = explicitHead !== null ? Math.max(explicitHead, derivedMax) : derivedMax
  return {
    minChapter,
    headChapter,
    availableChapters: sorted,
  }
}

function cloneCultivation(
  cultivation: CharacterCultivationProgress | undefined,
): CharacterCultivationProgress | undefined {
  if (!cultivation) return undefined
  return {
    ...cultivation,
    ...(cultivation.milestones
      ? { milestones: cultivation.milestones.map((m) => ({ ...m })) }
      : {}),
  }
}

function cloneCharacter(character: CharacterState): CharacterState {
  return {
    ...character,
    equipment: [...(character.equipment ?? [])],
    abilities: [...(character.abilities ?? [])],
    relationships: { ...(character.relationships ?? {}) },
    ...(character.emotion ? { emotion: { ...character.emotion } } : {}),
    ...(character.cultivation ? { cultivation: cloneCultivation(character.cultivation) } : {}),
    ...(character.chapterSnapshots
      ? {
          chapterSnapshots: Object.fromEntries(
            Object.entries(character.chapterSnapshots).map(([key, snap]) => [
              key,
              {
                ...snap,
                equipment: [...(snap.equipment ?? [])],
                abilities: [...(snap.abilities ?? [])],
                ...(snap.cultivation ? { cultivation: cloneCultivation(snap.cultivation) } : {}),
              },
            ]),
          ),
        }
      : {}),
  }
}

function cloneCharacterStore(store: CharacterStateStore): CharacterStateStore {
  return {
    lastUpdated: store.lastUpdated,
    characters: store.characters.map(cloneCharacter),
  }
}

function cloneResourceEntry(entry: ResourceEntry): ResourceEntry {
  return {
    ...entry,
    ...(entry.aliases ? { aliases: [...entry.aliases] } : {}),
    transferHistory: (entry.transferHistory ?? []).map((tr) => ({ ...tr })),
    ...(entry.chapterBalances
      ? {
          chapterBalances: Object.fromEntries(
            Object.entries(entry.chapterBalances).map(([key, snap]) => [key, { ...snap }]),
          ),
        }
      : {}),
  }
}

function cloneResourceStore(store: ResourceLedgerStore): ResourceLedgerStore {
  return {
    lastUpdated: store.lastUpdated,
    entries: store.entries.map(cloneResourceEntry),
  }
}

function cloneForeshadowing(item: Foreshadowing): Foreshadowing {
  return {
    ...item,
    advancedChapters: [...(item.advancedChapters ?? [])],
    relatedCharacters: [...(item.relatedCharacters ?? [])],
    relatedEvents: [...(item.relatedEvents ?? [])],
    ...(item.targetPayoffRange
      ? { targetPayoffRange: [item.targetPayoffRange[0], item.targetPayoffRange[1]] }
      : {}),
  }
}

function resolveForeshadowingStatusAsOf(
  item: Foreshadowing,
  cutoff: number,
  advancedAsOf: readonly number[],
  isHead: boolean,
): { readonly status: ForeshadowingStatus; readonly resolvedChapter?: number } {
  const baselineStatus: ForeshadowingStatus = advancedAsOf.length > 0 ? "advanced" : "planted"
  const resolvedCh = toPositiveChapter(item.resolvedChapter)

  if (item.status === "resolved") {
    if (resolvedCh !== null && resolvedCh <= cutoff) {
      return { status: "resolved", resolvedChapter: resolvedCh }
    }
    if (resolvedCh === null && isHead) {
      return { status: "resolved" }
    }
    return { status: baselineStatus }
  }

  if (item.status === "abandoned") {
    if (resolvedCh !== null && resolvedCh <= cutoff) {
      return { status: "abandoned", resolvedChapter: resolvedCh }
    }
    if (resolvedCh === null && isHead) {
      return { status: "abandoned" }
    }
    return { status: baselineStatus }
  }

  return { status: baselineStatus }
}

function sliceForeshadowingStoreAsOf(
  store: ForeshadowingStore,
  cutoff: number,
  isHead: boolean,
): { readonly store: ForeshadowingStore; readonly filteredFutureCount: number } {
  const items: Foreshadowing[] = []
  let filteredFutureCount = 0

  for (const rawItem of store.items) {
    const plantedCh = toPositiveChapter(rawItem.plantedChapter)
    if (plantedCh === null || plantedCh > cutoff) {
      filteredFutureCount += 1
      continue
    }

    const advancedAsOf = Array.from(
      new Set(
        (rawItem.advancedChapters ?? [])
          .map((ch) => toPositiveChapter(ch))
          .filter((ch): ch is number => ch !== null && ch <= cutoff),
      ),
    ).sort((a, b) => a - b)

    const resolved = resolveForeshadowingStatusAsOf(rawItem, cutoff, advancedAsOf, isHead)
    const cloned = cloneForeshadowing(rawItem)
    cloned.plantedChapter = plantedCh
    cloned.advancedChapters = advancedAsOf
    cloned.status = resolved.status
    if (resolved.resolvedChapter !== undefined) {
      cloned.resolvedChapter = resolved.resolvedChapter
    } else {
      delete cloned.resolvedChapter
    }
    items.push(cloned)
  }

  return {
    store: {
      lastUpdated: store.lastUpdated,
      items,
    },
    filteredFutureCount,
  }
}

function isCharacterAlive(character: CharacterState): boolean {
  return character.isAlive === true || (character.isAlive !== false && character.deathChapter == null)
}

function computeSnapshotMetrics(
  characters: readonly CharacterState[],
  resources: readonly ResourceEntry[],
  foreshadowings: readonly Foreshadowing[],
  filteredFutureCharacters: number,
  filteredFutureResources: number,
  filteredFutureForeshadowings: number,
  truncatedCharacterCount: number,
): WorldSnapshotMetrics {
  let aliveCharacters = 0
  for (const ch of characters) {
    if (isCharacterAlive(ch)) aliveCharacters += 1
  }

  let activeForeshadowings = 0
  let resolvedForeshadowings = 0
  let abandonedForeshadowings = 0
  for (const f of foreshadowings) {
    if (f.status === "resolved") resolvedForeshadowings += 1
    else if (f.status === "abandoned") abandonedForeshadowings += 1
    else activeForeshadowings += 1
  }

  return {
    totalCharacters: characters.length,
    aliveCharacters,
    deceasedCharacters: characters.length - aliveCharacters,
    totalResources: resources.length,
    activeForeshadowings,
    resolvedForeshadowings,
    abandonedForeshadowings,
    totalForeshadowings: foreshadowings.length,
    filteredFutureCharacters,
    filteredFutureResources,
    filteredFutureForeshadowings,
    truncatedCharacterCount,
  }
}

function emptyCharacterStore(): CharacterStateStore {
  return { characters: [], lastUpdated: "" }
}

function emptyResourceStore(): ResourceLedgerStore {
  return { entries: [], lastUpdated: "" }
}

function emptyForeshadowingStore(): ForeshadowingStore {
  return { items: [], lastUpdated: "" }
}

/**
 * 构建截止指定章号 `asOfChapter` 的只读世界状态快照（聚合角色/资源/伏笔）。
 * - 非 head 历史态返回 `isReadOnlyReplay = true`；
 * - 显式透传 `truncatedCharacters`，绝不伪造裁剪区间内的历史状态。
 */
export function buildWorldSnapshotAsOf(input: BuildWorldSnapshotInput): WorldSnapshotAsOf {
  const safeCharStore = input.characterStore ?? emptyCharacterStore()
  const safeResourceStore = input.resourceStore ?? emptyResourceStore()
  const safeForeshadowingStore = input.foreshadowingStore ?? emptyForeshadowingStore()

  const range = deriveWorldChapterRange(input)
  const headChapter = range.headChapter
  const requestedChapter = toPositiveChapter(input.asOfChapter)
  const effectiveChapter = requestedChapter ?? headChapter
  const isReadOnlyReplay = requestedChapter !== null && requestedChapter < headChapter

  const sliceCutoff = isReadOnlyReplay ? effectiveChapter : undefined
  const charResult = sliceCharacterStateStoreAsOf(safeCharStore, sliceCutoff)
  const resourceResult = sliceResourceLedgerAsOf(safeResourceStore, sliceCutoff, {
    dedupeCanonical: input.dedupeCanonicalResources !== false,
  })
  const foreshadowResult = sliceForeshadowingStoreAsOf(
    safeForeshadowingStore,
    effectiveChapter,
    !isReadOnlyReplay,
  )

  const truncatedCharacters = [...(charResult.truncatedCharacters ?? [])].sort((a, b) =>
    a.localeCompare(b),
  )
  const clonedCharStore = cloneCharacterStore(charResult.store)
  const clonedResourceStore = cloneResourceStore(resourceResult.store)
  const metrics = computeSnapshotMetrics(
    clonedCharStore.characters,
    clonedResourceStore.entries,
    foreshadowResult.store.items,
    charResult.filteredFutureCount,
    resourceResult.filteredFutureCount,
    foreshadowResult.filteredFutureCount,
    truncatedCharacters.length,
  )

  return {
    asOfChapter: effectiveChapter,
    headChapter,
    isReadOnlyReplay,
    characterStore: clonedCharStore,
    resourceStore: clonedResourceStore,
    foreshadowingStore: foreshadowResult.store,
    truncatedCharacters,
    metrics,
  }
}

function formatVitalState(character: CharacterState): string {
  if (!isCharacterAlive(character)) {
    return character.deathChapter !== undefined ? `deceased@Ch.${character.deathChapter}` : "deceased"
  }
  return "alive"
}

function formatCultivation(character: CharacterState): string {
  const c = character.cultivation
  if (!c) return ""
  const parts = [c.system?.trim(), c.realm?.trim(), c.stage?.trim()].filter(
    (part): part is string => Boolean(part),
  )
  return parts.join(" / ")
}

function formatSortedStringList(values: readonly string[] | undefined): string {
  if (!values || values.length === 0) return ""
  return Array.from(new Set(values.map((v) => v.trim()).filter(Boolean)))
    .sort((a, b) => a.localeCompare(b))
    .join(", ")
}

function formatResourceBalance(entry: ResourceEntry): string {
  if (entry.currentBalance === undefined) return ""
  const unit = entry.unit?.trim()
  return unit ? `${entry.currentBalance} ${unit}` : String(entry.currentBalance)
}

function pushIfChanged(
  changes: WorldFieldChange[],
  field: string,
  before: string,
  after: string,
): void {
  if (before !== after) {
    changes.push({ field, before, after })
  }
}

function diffCharacterPair(before: CharacterState, after: CharacterState): WorldFieldChange[] {
  const changes: WorldFieldChange[] = []
  pushIfChanged(changes, "location", before.currentLocation.trim(), after.currentLocation.trim())
  pushIfChanged(changes, "status", before.status.trim(), after.status.trim())
  pushIfChanged(changes, "vital", formatVitalState(before), formatVitalState(after))
  pushIfChanged(changes, "cultivation", formatCultivation(before), formatCultivation(after))
  pushIfChanged(
    changes,
    "equipment",
    formatSortedStringList(before.equipment),
    formatSortedStringList(after.equipment),
  )
  pushIfChanged(
    changes,
    "abilities",
    formatSortedStringList(before.abilities),
    formatSortedStringList(after.abilities),
  )
  return changes
}

function diffResourcePair(before: ResourceEntry, after: ResourceEntry): WorldFieldChange[] {
  const changes: WorldFieldChange[] = []
  pushIfChanged(changes, "holder", before.currentHolder.trim(), after.currentHolder.trim())
  pushIfChanged(changes, "balance", formatResourceBalance(before), formatResourceBalance(after))
  pushIfChanged(changes, "itemState", (before.itemState ?? "").trim(), (after.itemState ?? "").trim())
  pushIfChanged(
    changes,
    "locationNote",
    (before.locationNote ?? "").trim(),
    (after.locationNote ?? "").trim(),
  )
  return changes
}

function diffForeshadowingPair(before: Foreshadowing, after: Foreshadowing): WorldFieldChange[] {
  const changes: WorldFieldChange[] = []
  pushIfChanged(changes, "status", before.status, after.status)
  pushIfChanged(
    changes,
    "advancedChapters",
    (before.advancedChapters ?? []).map((n) => `Ch.${n}`).join(", "),
    (after.advancedChapters ?? []).map((n) => `Ch.${n}`).join(", "),
  )
  pushIfChanged(
    changes,
    "resolvedChapter",
    before.resolvedChapter !== undefined ? `Ch.${before.resolvedChapter}` : "",
    after.resolvedChapter !== undefined ? `Ch.${after.resolvedChapter}` : "",
  )
  return changes
}

function diffCharacterSnapshots(
  fromSnapshot: WorldSnapshotAsOf,
  toSnapshot: WorldSnapshotAsOf,
  truncatedUnionSet: ReadonlySet<string>,
): CharacterSnapshotDiffEntry[] {
  const fromMap = new Map<string, CharacterState>()
  const toMap = new Map<string, CharacterState>()
  for (const ch of fromSnapshot.characterStore.characters) fromMap.set(ch.characterName, ch)
  for (const ch of toSnapshot.characterStore.characters) toMap.set(ch.characterName, ch)

  const allNames = Array.from(new Set([...fromMap.keys(), ...toMap.keys()])).sort((a, b) =>
    a.localeCompare(b),
  )
  const diffs: CharacterSnapshotDiffEntry[] = []

  for (const name of allNames) {
    const before = fromMap.get(name)
    const after = toMap.get(name)
    if (!before && after) {
      // 若角色在起点命中历史裁剪窗，绝不误报为「新登场」
      if (truncatedUnionSet.has(name)) continue
      diffs.push({ characterName: name, kind: "added", changes: [], after })
    } else if (before && !after) {
      // 若角色在终点命中历史裁剪窗，绝不误报为「被移除」
      if (truncatedUnionSet.has(name)) continue
      diffs.push({ characterName: name, kind: "removed", changes: [], before })
    } else if (before && after) {
      const changes = diffCharacterPair(before, after)
      if (changes.length > 0) {
        diffs.push({ characterName: name, kind: "changed", changes, before, after })
      }
    }
  }
  return diffs
}

function diffResourceSnapshots(
  fromSnapshot: WorldSnapshotAsOf,
  toSnapshot: WorldSnapshotAsOf,
): ResourceSnapshotDiffEntry[] {
  const fromMap = new Map<string, ResourceEntry>()
  const toMap = new Map<string, ResourceEntry>()
  for (const entry of fromSnapshot.resourceStore.entries) {
    const key = normalizeResourceCanonicalKey(entry.item, entry.canonicalKey)
    if (key) fromMap.set(key, entry)
  }
  for (const entry of toSnapshot.resourceStore.entries) {
    const key = normalizeResourceCanonicalKey(entry.item, entry.canonicalKey)
    if (key) toMap.set(key, entry)
  }

  const allKeys = Array.from(new Set([...fromMap.keys(), ...toMap.keys()])).sort((a, b) =>
    a.localeCompare(b),
  )
  const diffs: ResourceSnapshotDiffEntry[] = []

  for (const key of allKeys) {
    const before = fromMap.get(key)
    const after = toMap.get(key)
    if (!before && after) {
      diffs.push({ canonicalKey: key, item: after.item, kind: "added", changes: [], after })
    } else if (before && !after) {
      diffs.push({ canonicalKey: key, item: before.item, kind: "removed", changes: [], before })
    } else if (before && after) {
      const changes = diffResourcePair(before, after)
      if (changes.length > 0) {
        diffs.push({ canonicalKey: key, item: after.item, kind: "changed", changes, before, after })
      }
    }
  }
  return diffs
}

function diffForeshadowingSnapshots(
  fromSnapshot: WorldSnapshotAsOf,
  toSnapshot: WorldSnapshotAsOf,
): ForeshadowingSnapshotDiffEntry[] {
  const fromMap = new Map<string, Foreshadowing>()
  const toMap = new Map<string, Foreshadowing>()
  for (const item of fromSnapshot.foreshadowingStore.items) fromMap.set(item.id, item)
  for (const item of toSnapshot.foreshadowingStore.items) toMap.set(item.id, item)

  const allIds = Array.from(new Set([...fromMap.keys(), ...toMap.keys()])).sort((a, b) =>
    a.localeCompare(b),
  )
  const diffs: ForeshadowingSnapshotDiffEntry[] = []

  for (const id of allIds) {
    const before = fromMap.get(id)
    const after = toMap.get(id)
    if (!before && after) {
      diffs.push({
        id,
        name: after.name,
        kind: "added",
        statusAfter: after.status,
        changes: [],
        after,
      })
    } else if (before && !after) {
      diffs.push({
        id,
        name: before.name,
        kind: "removed",
        statusBefore: before.status,
        changes: [],
        before,
      })
    } else if (before && after) {
      const changes = diffForeshadowingPair(before, after)
      if (changes.length > 0) {
        diffs.push({
          id,
          name: after.name,
          kind: "changed",
          statusBefore: before.status,
          statusAfter: after.status,
          changes,
          before,
          after,
        })
      }
    }
  }
  return diffs
}

function countByKind<T extends { readonly kind: WorldDiffChangeKind }>(
  entries: readonly T[],
): { readonly added: number; readonly removed: number; readonly changed: number } {
  let added = 0
  let removed = 0
  let changed = 0
  for (const entry of entries) {
    if (entry.kind === "added") added += 1
    else if (entry.kind === "removed") removed += 1
    else changed += 1
  }
  return { added, removed, changed }
}

/**
 * 计算任意两章世界快照（`Ch.A -> Ch.B`）的结构化差量 Diff，并透传两端裁剪角色警示。
 */
export function diffWorldSnapshots(
  fromSnapshot: WorldSnapshotAsOf,
  toSnapshot: WorldSnapshotAsOf,
): WorldSnapshotDiff {
  const truncatedCharactersFrom = [...fromSnapshot.truncatedCharacters]
  const truncatedCharactersTo = [...toSnapshot.truncatedCharacters]
  const truncatedCharactersUnion = Array.from(
    new Set([...truncatedCharactersFrom, ...truncatedCharactersTo]),
  ).sort((a, b) => a.localeCompare(b))
  const truncatedSet = new Set(truncatedCharactersUnion)

  const characters = diffCharacterSnapshots(fromSnapshot, toSnapshot, truncatedSet)
  const resources = diffResourceSnapshots(fromSnapshot, toSnapshot)
  const foreshadowings = diffForeshadowingSnapshots(fromSnapshot, toSnapshot)

  const charCounts = countByKind(characters)
  const resourceCounts = countByKind(resources)
  const foreshadowCounts = countByKind(foreshadowings)

  return {
    fromChapter: fromSnapshot.asOfChapter,
    toChapter: toSnapshot.asOfChapter,
    characters,
    resources,
    foreshadowings,
    truncatedCharactersFrom,
    truncatedCharactersTo,
    truncatedCharactersUnion,
    summary: {
      characterAdded: charCounts.added,
      characterRemoved: charCounts.removed,
      characterChanged: charCounts.changed,
      resourceAdded: resourceCounts.added,
      resourceRemoved: resourceCounts.removed,
      resourceChanged: resourceCounts.changed,
      foreshadowingAdded: foreshadowCounts.added,
      foreshadowingRemoved: foreshadowCounts.removed,
      foreshadowingChanged: foreshadowCounts.changed,
      totalChanges: characters.length + resources.length + foreshadowings.length,
    },
  }
}
