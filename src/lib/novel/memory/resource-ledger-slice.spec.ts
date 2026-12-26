// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { ResourceLedgerStore } from "./resource-ledger"
import {
  mergeResourceEntriesByCanonicalKey,
  normalizeResourceCanonicalKey,
  pruneResourceLedgerFutureAfterChapter,
  sliceResourceLedgerAsOf,
  upsertResourceEntryWithCanonicalKey,
} from "./resource-ledger-slice"

describe("resource-ledger-slice Wave A canonicalKey & time slicing", () => {
  it("normalizes canonicalKey with parenthetical/whitespace stripping and prefers explicit key", () => {
    expect(normalizeResourceCanonicalKey("个人现银（零钱）")).toBe("个人现银")
    expect(normalizeResourceCanonicalKey("玄灵 - 丹药")).toBe("玄灵丹药")
    expect(normalizeResourceCanonicalKey("银两", "Silver · Main")).toBe("silvermain")
  })

  it("merges synonymous entries by canonicalKey preserving aliases and transfer history", () => {
    const merged = mergeResourceEntriesByCanonicalKey([
      {
        item: "个人现银",
        canonicalKey: "silver",
        currentHolder: "林砚",
        acquiredChapter: 1,
        currentBalance: 100,
        lastAuditedChapter: 2,
        transferHistory: [{ fromChapter: 1, fromHolder: "", toHolder: "林砚", kind: "stock", stockBalance: 100 }],
      },
      {
        item: "世俗现银",
        canonicalKey: "silver",
        currentHolder: "林砚",
        acquiredChapter: 3,
        currentBalance: 250,
        lastAuditedChapter: 5,
        transferHistory: [{ fromChapter: 5, fromHolder: "商行", toHolder: "林砚", kind: "transfer", stockBalance: 250 }],
      },
    ])
    expect(merged.mergedCount).toBe(1)
    expect(merged.entries).toHaveLength(1)
    expect(merged.entries[0]?.currentBalance).toBe(250)
    expect(merged.entries[0]?.acquiredChapter).toBe(1)
    expect(merged.entries[0]?.aliases).toContain("世俗现银")
    expect(merged.entries[0]?.transferHistory).toHaveLength(2)
  })

  it("slices ledger strictly <= asOfChapter and drops future-only items and balances", () => {
    const store: ResourceLedgerStore = {
      lastUpdated: "2026-12-01T00:00:00Z",
      entries: [
        {
          item: "灵石",
          canonicalKey: "spirit_stone",
          currentHolder: "苏晚",
          acquiredChapter: 1,
          currentBalance: 90,
          lastAuditedChapter: 10,
          chapterBalances: {
            "2": { chapterNumber: 2, balance: 20, holder: "林砚" },
            "10": { chapterNumber: 10, balance: 90, holder: "苏晚" },
          },
          transferHistory: [
            { fromChapter: 2, fromHolder: "", toHolder: "林砚", kind: "stock", stockBalance: 20 },
            { fromChapter: 10, fromHolder: "林砚", toHolder: "苏晚", kind: "transfer", stockBalance: 90 },
          ],
        },
        {
          item: "未来神器",
          canonicalKey: "future_relic",
          currentHolder: "林砚",
          acquiredChapter: 12,
          lastAuditedChapter: 12,
          transferHistory: [],
        },
      ],
    }

    const sliced = sliceResourceLedgerAsOf(store, 5)
    expect(sliced.filteredFutureCount).toBe(1)
    expect(sliced.store.entries).toHaveLength(1)
    expect(sliced.store.entries[0]?.currentHolder).toBe("林砚")
    expect(sliced.store.entries[0]?.currentBalance).toBe(20)
    expect(sliced.store.entries[0]?.transferHistory).toHaveLength(1)
  })

  it("upserts in place by canonicalKey and prunes future data with overwriteFuture", () => {
    const initial: ResourceLedgerStore = {
      lastUpdated: "2026-12-01T00:00:00Z",
      entries: [
        {
          item: "银票",
          canonicalKey: "bank_note",
          currentHolder: "林砚",
          acquiredChapter: 1,
          currentBalance: 500,
          lastAuditedChapter: 12,
          chapterBalances: {
            "2": { chapterNumber: 2, balance: 100, holder: "林砚" },
            "12": { chapterNumber: 12, balance: 500, holder: "王府" },
          },
          transferHistory: [
            { fromChapter: 2, fromHolder: "", toHolder: "林砚", kind: "stock", stockBalance: 100 },
            { fromChapter: 12, fromHolder: "林砚", toHolder: "王府", kind: "transfer", stockBalance: 500 },
          ],
        },
      ],
    }

    const upserted = upsertResourceEntryWithCanonicalKey(
      initial,
      {
        item: "大胤银票",
        canonicalKey: "bank_note",
        holder: "沈舟",
        chapterNumber: 4,
        balance: 180,
        unit: "两",
        overwriteFuture: true,
      },
      "2026-12-02T00:00:00Z",
    )
    expect(upserted.prunedFutureCount).toBeGreaterThan(0)
    expect(upserted.store.entries).toHaveLength(1)
    expect(upserted.store.entries[0]?.currentHolder).toBe("沈舟")
    expect(upserted.store.entries[0]?.currentBalance).toBe(180)
    expect(upserted.store.entries[0]?.chapterBalances?.["12"]).toBeUndefined()
    expect(upserted.store.entries[0]?.aliases).toContain("大胤银票")

    const pruned = pruneResourceLedgerFutureAfterChapter(
      upserted.store,
      2,
      "2026-12-03T00:00:00Z",
      "bank_note",
    )
    expect(pruned.prunedFutureCount).toBeGreaterThan(0)
    expect(pruned.store.entries[0]?.currentHolder).toBe("林砚")
    expect(pruned.store.entries[0]?.currentBalance).toBe(100)
  })
})
