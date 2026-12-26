// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * resource-ledger-slice.ts — 资源账本唯一 `canonicalKey` 归并与按章时间切片纯函数模块。
 *
 * 解决百万字长篇中：
 * - 同物异名（如「个人现银」/「世俗现银」）分裂成多行重复台账；
 * - 早期章回读泄露未来章转移/结余；
 * - 错误未来章状态难以按章清理覆盖。
 */

import type {
  ResourceChapterBalanceSnapshot,
  ResourceEntry,
  ResourceLedgerStore,
  ResourceTransfer,
} from "./resource-ledger"

export interface ResourceLedgerSliceResult {
  store: ResourceLedgerStore
  filteredFutureCount: number
  mergedCanonicalCount: number
}

export interface UpsertCanonicalResourceInput {
  item: string
  canonicalKey?: string
  holder: string
  chapterNumber: number
  balance?: number
  unit?: string
  notes?: string
  overwriteFuture?: boolean
  pruneFutureAfterChapter?: number
}

/**
 * 生成资源条目的唯一归并主键（优先显式 canonicalKey）。
 */
export function normalizeResourceCanonicalKey(
  item: string,
  explicitCanonicalKey?: string,
): string {
  const raw = explicitCanonicalKey?.trim() ? explicitCanonicalKey.trim() : item.trim()
  return raw
    .replace(/[（(][^（）()]*[）)]/g, "")
    .replace(/[\s·•_—–-]+/g, "")
    .toLowerCase()
}

function dedupeTransfers(transfers: readonly ResourceTransfer[]): ResourceTransfer[] {
  const seen = new Set<string>()
  const result: ResourceTransfer[] = []
  for (const tr of transfers) {
    const sig = `${tr.fromChapter}|${tr.fromHolder}|${tr.toHolder}|${tr.kind ?? ""}|${tr.delta ?? ""}|${tr.stockBalance ?? ""}|${tr.unit ?? ""}`
    if (seen.has(sig)) continue
    seen.add(sig)
    result.push({ ...tr })
  }
  return result.sort((a, b) => a.fromChapter - b.fromChapter)
}

function mergeTwoResourceEntries(
  base: ResourceEntry,
  incoming: ResourceEntry,
  canonicalKey: string,
): ResourceEntry {
  const aliases = new Set<string>([...(base.aliases ?? []), ...(incoming.aliases ?? [])])
  if (base.item !== incoming.item) aliases.add(incoming.item)
  const mergedBalances: Record<string, ResourceChapterBalanceSnapshot> = {
    ...(base.chapterBalances ?? {}),
    ...(incoming.chapterBalances ?? {}),
  }
  const transferHistory = dedupeTransfers([...base.transferHistory, ...incoming.transferHistory])
  const acquiredChapter = Math.min(base.acquiredChapter, incoming.acquiredChapter)
  const baseAudit = base.lastAuditedChapter ?? base.acquiredChapter
  const incomingAudit = incoming.lastAuditedChapter ?? incoming.acquiredChapter
  const preferIncoming = incomingAudit >= baseAudit
  const primary = preferIncoming ? incoming : base
  const secondary = preferIncoming ? base : incoming
  return {
    ...secondary,
    ...primary,
    item: base.item,
    canonicalKey,
    acquiredChapter,
    transferHistory,
    ...(aliases.size > 0 ? { aliases: [...aliases] } : {}),
    ...(Object.keys(mergedBalances).length > 0 ? { chapterBalances: mergedBalances } : {}),
    ...(primary.currentBalance !== undefined
      ? { currentBalance: primary.currentBalance }
      : secondary.currentBalance !== undefined
        ? { currentBalance: secondary.currentBalance }
        : {}),
    ...(primary.unit ?? secondary.unit ? { unit: primary.unit ?? secondary.unit } : {}),
    lastAuditedChapter: Math.max(baseAudit, incomingAudit),
  }
}

/**
 * 按唯一 `canonicalKey` 归并重复资源条目（保留全部流水与别名）。
 */
export function mergeResourceEntriesByCanonicalKey(
  entries: readonly ResourceEntry[],
): { entries: ResourceEntry[]; mergedCount: number } {
  const byKey = new Map<string, ResourceEntry>()
  const order: string[] = []
  let mergedCount = 0

  for (const entry of entries) {
    const key = normalizeResourceCanonicalKey(entry.item, entry.canonicalKey)
    if (!key) continue
    const normalized: ResourceEntry = {
      ...entry,
      canonicalKey: entry.canonicalKey?.trim() || key,
      transferHistory: [...entry.transferHistory],
      ...(entry.chapterBalances ? { chapterBalances: { ...entry.chapterBalances } } : {}),
      ...(entry.aliases ? { aliases: [...entry.aliases] } : {}),
    }
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, normalized)
      order.push(key)
    } else {
      byKey.set(key, mergeTwoResourceEntries(existing, normalized, key))
      mergedCount += 1
    }
  }

  return {
    entries: order.map((key) => byKey.get(key)!),
    mergedCount,
  }
}

function sliceSingleEntryAsOf(entry: ResourceEntry, cutoff: number): ResourceEntry | null {
  if (!Number.isInteger(entry.acquiredChapter) || entry.acquiredChapter <= 0) return null
  if (entry.acquiredChapter > cutoff) return null

  const slicedHistory = entry.transferHistory
    .filter((tr) => tr.fromChapter <= cutoff)
    .sort((a, b) => a.fromChapter - b.fromChapter)
  const hasFutureTransfer = entry.transferHistory.some((tr) => tr.fromChapter > cutoff)

  if (entry.chapterBalances) {
    const candidates = Object.values(entry.chapterBalances)
      .filter((snap) => Number.isInteger(snap.chapterNumber) && snap.chapterNumber <= cutoff)
      .sort((a, b) => a.chapterNumber - b.chapterNumber)
    const latestSnap = candidates[candidates.length - 1]
    if (latestSnap) {
      return {
        ...entry,
        currentHolder: latestSnap.holder,
        currentBalance: latestSnap.balance,
        ...(latestSnap.unit ? { unit: latestSnap.unit } : {}),
        lastAuditedChapter: latestSnap.chapterNumber,
        transferHistory: slicedHistory,
      }
    }
  }

  // 若存在未来流水且缺少章号快照，严格从 <= cutoff 的历史流水恢复，绝不回读未来 head。
  if (hasFutureTransfer) {
    const latestTransfer = slicedHistory[slicedHistory.length - 1]
    if (!latestTransfer) return null
    const slicedBalance = latestTransfer.stockBalance
    return {
      ...entry,
      currentHolder: latestTransfer.toHolder,
      transferHistory: slicedHistory,
      lastAuditedChapter: latestTransfer.fromChapter,
      ...(slicedBalance !== undefined ? { currentBalance: slicedBalance } : {}),
    }
  }

  return {
    ...entry,
    transferHistory: slicedHistory,
  }
}

/**
 * 对资源账本执行 `canonicalKey` 归并与严格 `<= asOfChapter` 时间切片。
 */
export function sliceResourceLedgerAsOf(
  store: ResourceLedgerStore,
  asOfChapter?: number,
  options?: { dedupeCanonical?: boolean },
): ResourceLedgerSliceResult {
  const dedupeCanonical = options?.dedupeCanonical !== false
  const merged = dedupeCanonical
    ? mergeResourceEntriesByCanonicalKey(store.entries)
    : { entries: [...store.entries], mergedCount: 0 }

  if (asOfChapter === undefined) {
    return {
      store: { ...store, entries: merged.entries },
      filteredFutureCount: 0,
      mergedCanonicalCount: merged.mergedCount,
    }
  }

  const cutoff = Math.max(0, Math.floor(asOfChapter))
  const entries: ResourceEntry[] = []
  let filteredFutureCount = 0
  for (const entry of merged.entries) {
    const sliced = sliceSingleEntryAsOf(entry, cutoff)
    if (sliced) entries.push(sliced)
    else filteredFutureCount += 1
  }

  return {
    store: { ...store, entries },
    filteredFutureCount,
    mergedCanonicalCount: merged.mergedCount,
  }
}

function pruneEntryFutureData(entry: ResourceEntry, cutoff: number): {
  entry: ResourceEntry | null
  prunedCount: number
} {
  let prunedCount = 0
  const nextHistory = entry.transferHistory.filter((tr) => {
    if (tr.fromChapter > cutoff) {
      prunedCount += 1
      return false
    }
    return true
  })
  let nextBalances: Record<string, ResourceChapterBalanceSnapshot> | undefined
  if (entry.chapterBalances) {
    nextBalances = {}
    for (const [key, snap] of Object.entries(entry.chapterBalances)) {
      if (snap.chapterNumber > cutoff) {
        prunedCount += 1
      } else {
        nextBalances[key] = snap
      }
    }
  }
  const hasRemainingBalances = nextBalances && Object.keys(nextBalances).length > 0
  if (entry.acquiredChapter > cutoff && !hasRemainingBalances && nextHistory.length === 0) {
    return { entry: null, prunedCount: Math.max(prunedCount, 1) }
  }
  const sortedSnaps = hasRemainingBalances
    ? Object.values(nextBalances!).sort((a, b) => a.chapterNumber - b.chapterNumber)
    : []
  const latestSnap = sortedSnaps.length > 0 ? sortedSnaps[sortedSnaps.length - 1] : undefined
  const latestTransfer = nextHistory.length > 0 ? nextHistory[nextHistory.length - 1] : undefined
  return {
    entry: {
      ...entry,
      transferHistory: nextHistory,
      ...(hasRemainingBalances ? { chapterBalances: nextBalances } : {}),
      ...(latestSnap
        ? {
            currentHolder: latestSnap.holder,
            currentBalance: latestSnap.balance,
            ...(latestSnap.unit ? { unit: latestSnap.unit } : {}),
            lastAuditedChapter: latestSnap.chapterNumber,
          }
        : latestTransfer
          ? {
              currentHolder: latestTransfer.toHolder,
              lastAuditedChapter: latestTransfer.fromChapter,
              ...(latestTransfer.stockBalance !== undefined
                ? { currentBalance: latestTransfer.stockBalance }
                : {}),
            }
          : {}),
    },
    prunedCount,
  }
}

function buildNextChapterBalances(
  prevItem: ResourceEntry | undefined,
  input: UpsertCanonicalResourceInput,
  safeChapter: number,
  resolvedUnit: string | undefined,
  resolvedBalance: number | undefined,
): Record<string, ResourceChapterBalanceSnapshot> {
  const nextBalances: Record<string, ResourceChapterBalanceSnapshot> = {
    ...(prevItem?.chapterBalances ?? {}),
  }
  if (resolvedBalance !== undefined) {
    nextBalances[String(safeChapter)] = {
      chapterNumber: safeChapter,
      balance: resolvedBalance,
      holder: input.holder,
      ...(resolvedUnit ? { unit: resolvedUnit } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
    }
  }
  return nextBalances
}

function buildNextTransferHistory(
  prevItem: ResourceEntry | undefined,
  input: UpsertCanonicalResourceInput,
  safeChapter: number,
  fromHolder: string,
  resolvedUnit: string | undefined,
  resolvedBalance: number | undefined,
): ResourceTransfer[] {
  const transferred = Boolean(fromHolder && fromHolder !== input.holder)
  return dedupeTransfers([
    ...(prevItem?.transferHistory ?? []),
    {
      fromChapter: safeChapter,
      fromHolder,
      toHolder: input.holder,
      kind: transferred ? "transfer" : fromHolder ? "stock" : "gain",
      ...(resolvedBalance !== undefined ? { stockBalance: resolvedBalance } : {}),
      ...(resolvedUnit ? { unit: resolvedUnit } : {}),
    },
  ])
}

function buildUpsertedResourceEntry(
  prevItem: ResourceEntry | undefined,
  input: UpsertCanonicalResourceInput,
  safeChapter: number,
  canonicalKey: string,
): ResourceEntry {
  const fromHolder = prevItem?.currentHolder ?? ""
  const resolvedUnit = input.unit?.trim() || prevItem?.unit
  const resolvedBalance = input.balance !== undefined ? input.balance : prevItem?.currentBalance
  const nextBalances = buildNextChapterBalances(prevItem, input, safeChapter, resolvedUnit, resolvedBalance)
  const aliases = new Set<string>(prevItem?.aliases ?? [])
  if (prevItem && prevItem.item !== input.item) aliases.add(input.item)
  return {
    item: prevItem?.item ?? input.item,
    canonicalKey: input.canonicalKey?.trim() || prevItem?.canonicalKey || canonicalKey,
    currentHolder: input.holder,
    acquiredChapter: prevItem ? Math.min(prevItem.acquiredChapter, safeChapter) : safeChapter,
    ...(fromHolder && fromHolder !== input.holder ? { transferredFrom: fromHolder } : {}),
    transferHistory: buildNextTransferHistory(prevItem, input, safeChapter, fromHolder, resolvedUnit, resolvedBalance),
    ...(aliases.size > 0 ? { aliases: [...aliases] } : {}),
    ...(Object.keys(nextBalances).length > 0 ? { chapterBalances: nextBalances } : {}),
    ...(resolvedUnit ? { unit: resolvedUnit } : {}),
    ...(resolvedBalance !== undefined ? { currentBalance: resolvedBalance } : {}),
    lastAuditedChapter: Math.max(prevItem?.lastAuditedChapter ?? 0, safeChapter),
  }
}

function applyCanonicalFuturePruning(
  entries: ResourceEntry[],
  canonicalKey: string,
  cutoff: number | undefined,
): { entries: ResourceEntry[]; prunedFutureCount: number } {
  if (cutoff === undefined) return { entries, prunedFutureCount: 0 }
  const pruned: ResourceEntry[] = []
  let prunedFutureCount = 0
  for (const entry of entries) {
    if (normalizeResourceCanonicalKey(entry.item, entry.canonicalKey) !== canonicalKey) {
      pruned.push(entry)
      continue
    }
    const res = pruneEntryFutureData(entry, cutoff)
    prunedFutureCount += res.prunedCount
    if (res.entry) pruned.push(res.entry)
  }
  return { entries: pruned, prunedFutureCount }
}

/**
 * 按唯一 `canonicalKey` 原地更新/归并资源条目，并支持清理错误未来态。
 */
export function upsertResourceEntryWithCanonicalKey(
  store: ResourceLedgerStore,
  input: UpsertCanonicalResourceInput,
  updatedAt: string,
): { store: ResourceLedgerStore; canonicalKey: string; prunedFutureCount: number } {
  const safeChapter = Math.max(1, Math.floor(input.chapterNumber))
  const canonicalKey = normalizeResourceCanonicalKey(input.item, input.canonicalKey)
  const merged = mergeResourceEntriesByCanonicalKey(store.entries)
  const idx = merged.entries.findIndex(
    (entry) => normalizeResourceCanonicalKey(entry.item, entry.canonicalKey) === canonicalKey,
  )
  const newEntry = buildUpsertedResourceEntry(idx >= 0 ? merged.entries[idx] : undefined, input, safeChapter, canonicalKey)
  const replaced =
    idx >= 0
      ? merged.entries.map((e, i) => (i === idx ? newEntry : e))
      : [...merged.entries, newEntry]
  const cutoff =
    input.pruneFutureAfterChapter !== undefined
      ? Math.max(0, Math.floor(input.pruneFutureAfterChapter))
      : input.overwriteFuture
        ? safeChapter
        : undefined
  const { entries, prunedFutureCount } = applyCanonicalFuturePruning(replaced, canonicalKey, cutoff)
  return {
    store: { entries, lastUpdated: updatedAt },
    canonicalKey,
    prunedFutureCount,
  }
}

/**
 * 仅裁剪资源账本内指定未来章号之后的错误数据。
 */
export function pruneResourceLedgerFutureAfterChapter(
  store: ResourceLedgerStore,
  afterChapter: number,
  updatedAt: string,
  targetCanonicalKey?: string,
): { store: ResourceLedgerStore; prunedFutureCount: number } {
  const cutoff = Math.max(0, Math.floor(afterChapter))
  const normalizedTarget = targetCanonicalKey
    ? normalizeResourceCanonicalKey("", targetCanonicalKey)
    : undefined
  const nextEntries: ResourceEntry[] = []
  let prunedFutureCount = 0
  for (const entry of store.entries) {
    if (
      normalizedTarget &&
      normalizeResourceCanonicalKey(entry.item, entry.canonicalKey) !== normalizedTarget
    ) {
      nextEntries.push(entry)
      continue
    }
    const res = pruneEntryFutureData(entry, cutoff)
    prunedFutureCount += res.prunedCount
    if (res.entry) nextEntries.push(res.entry)
  }
  return {
    store: { entries: nextEntries, lastUpdated: updatedAt },
    prunedFutureCount,
  }
}
