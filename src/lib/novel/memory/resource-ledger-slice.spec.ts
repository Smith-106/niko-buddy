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

  it("covers deduplication, missing-snapshot recovery, empty keys, and prune edge branches", () => {
    // 1. 重复流水去重 + 空 key 跳过 + preferIncoming=false 保留旧主条目 + unit/balance 回退
    const merged = mergeResourceEntriesByCanonicalKey([
      {
        item: "   ",
        currentHolder: "无",
        acquiredChapter: 1,
        transferHistory: [],
      },
      {
        item: "玉佩",
        currentHolder: "林砚",
        acquiredChapter: 2,
        currentBalance: 1,
        unit: "枚",
        lastAuditedChapter: 8,
        aliases: ["古玉"],
        chapterBalances: {
          "2": { chapterNumber: 2, balance: 1, holder: "林砚", unit: "枚" },
        },
        transferHistory: [
          { fromChapter: 2, fromHolder: "", toHolder: "林砚", kind: "gain", delta: 1, stockBalance: 1, unit: "枚" },
          { fromChapter: 2, fromHolder: "", toHolder: "林砚", kind: "gain", delta: 1, stockBalance: 1, unit: "枚" },
        ],
      },
      {
        item: "玉佩",
        currentHolder: "苏晚",
        acquiredChapter: 1,
        lastAuditedChapter: 3,
        transferHistory: [
          { fromChapter: 3, fromHolder: "林砚", toHolder: "苏晚" },
        ],
      },
    ])
    expect(merged.mergedCount).toBe(1)
    expect(merged.entries[0]?.currentHolder).toBe("林砚")
    expect(merged.entries[0]?.currentBalance).toBe(1)
    expect(merged.entries[0]?.unit).toBe("枚")
    expect(merged.entries[0]?.acquiredChapter).toBe(1)
    expect(merged.entries[0]?.transferHistory).toHaveLength(2)

    // 2. 无 asOfChapter + dedupeCanonical: false 保留原样
    const rawStore: ResourceLedgerStore = {
      lastUpdated: "2026-12-01T00:00:00Z",
      entries: [
        {
          item: "无快照令牌",
          currentHolder: "王府",
          acquiredChapter: 1,
          currentBalance: 5,
          transferHistory: [
            { fromChapter: 2, fromHolder: "", toHolder: "林砚", stockBalance: 2 },
            { fromChapter: 9, fromHolder: "林砚", toHolder: "王府", stockBalance: 5 },
          ],
        },
        {
          item: "仅未来流水物品",
          currentHolder: "王府",
          acquiredChapter: 1,
          transferHistory: [
            { fromChapter: 9, fromHolder: "", toHolder: "王府" },
          ],
        },
        {
          item: "无章号非法条目",
          currentHolder: "林砚",
          acquiredChapter: 0,
          transferHistory: [],
        },
        {
          item: "稳定无未来流水",
          currentHolder: "林砚",
          acquiredChapter: 1,
          chapterBalances: {
            "9": { chapterNumber: 9, balance: 99, holder: "林砚" },
          },
          transferHistory: [{ fromChapter: 1, fromHolder: "", toHolder: "林砚" }],
        },
      ],
    }
    expect(sliceResourceLedgerAsOf(rawStore, undefined, { dedupeCanonical: false }).store.entries).toHaveLength(4)
    expect(sliceResourceLedgerAsOf(rawStore).mergedCanonicalCount).toBe(0)

    const sliced = sliceResourceLedgerAsOf(rawStore, 4)
    expect(sliced.filteredFutureCount).toBe(2)
    expect(sliced.store.entries.find((e) => e.item === "无快照令牌")?.currentHolder).toBe("林砚")
    expect(sliced.store.entries.find((e) => e.item === "无快照令牌")?.currentBalance).toBe(2)
    expect(sliced.store.entries.find((e) => e.item === "稳定无未来流水")?.transferHistory).toHaveLength(1)

    // 3. upsert 全新条目 + 无 balance/unit + pruneFutureAfterChapter 显式裁剪 + 不匹配条目跳过
    const added = upsertResourceEntryWithCanonicalKey(
      { lastUpdated: "2026-12-01T00:00:00Z", entries: [merged.entries[0]!] },
      {
        item: "信物",
        holder: "沈舟",
        chapterNumber: 6,
        notes: "初获",
      },
      "2026-12-02T00:00:00Z",
    )
    expect(added.store.entries).toHaveLength(2)

    const updatedWithFuturePrune = upsertResourceEntryWithCanonicalKey(
      added.store,
      {
        item: "信物",
        holder: "沈舟",
        chapterNumber: 3,
        balance: 2,
        notes: "修正",
        pruneFutureAfterChapter: 3,
      },
      "2026-12-03T00:00:00Z",
    )
    expect(updatedWithFuturePrune.prunedFutureCount).toBe(1)

    // 4. pruneResourceLedgerFutureAfterChapter：跳过不匹配 key、删除仅未来获得条目、从流水恢复
    const pruneStore: ResourceLedgerStore = {
      lastUpdated: "2026-12-01T00:00:00Z",
      entries: [
        {
          item: "保留物",
          canonicalKey: "keep",
          currentHolder: "林砚",
          acquiredChapter: 10,
          transferHistory: [],
        },
        {
          item: "未来物",
          canonicalKey: "drop",
          currentHolder: "林砚",
          acquiredChapter: 10,
          transferHistory: [],
        },
        {
          item: "流水恢复物",
          canonicalKey: "hist",
          currentHolder: "王府",
          acquiredChapter: 1,
          transferHistory: [
            { fromChapter: 2, fromHolder: "", toHolder: "林砚", stockBalance: 7 },
            { fromChapter: 8, fromHolder: "林砚", toHolder: "王府", stockBalance: 1 },
          ],
        },
        {
          item: "无余额无未来物",
          canonicalKey: "plain",
          currentHolder: "苏晚",
          acquiredChapter: 1,
          transferHistory: [],
        },
      ],
    }
    const skipRes = pruneResourceLedgerFutureAfterChapter(pruneStore, 4, "2026-12-04T00:00:00Z", "drop")
    expect(skipRes.store.entries.some((e) => e.canonicalKey === "keep")).toBe(true)
    expect(skipRes.store.entries.some((e) => e.canonicalKey === "drop")).toBe(false)

    const allRes = pruneResourceLedgerFutureAfterChapter(pruneStore, 4, "2026-12-05T00:00:00Z")
    expect(allRes.store.entries.find((e) => e.canonicalKey === "hist")?.currentHolder).toBe("林砚")
    expect(allRes.store.entries.find((e) => e.canonicalKey === "hist")?.currentBalance).toBe(7)
    expect(allRes.store.entries.find((e) => e.canonicalKey === "plain")?.currentHolder).toBe("苏晚")
  })

  it("Wave A Batch 3: multi-snapshot sorting, unit/balance fallback, empty-balance transfer recovery, and prune drop", () => {
    // 1. 两条同名极简条目合并（均无 aliases/chapterBalances/currentBalance/unit/lastAuditedChapter）
    const minimalMerge = mergeResourceEntriesByCanonicalKey([
      {
        item: "玄铁矿",
        currentHolder: "甲",
        acquiredChapter: 1,
        unit: "斤",
        transferHistory: [],
      },
      {
        item: "玄铁矿",
        currentHolder: "乙",
        acquiredChapter: 2,
        transferHistory: [],
      },
    ])
    expect(minimalMerge.mergedCount).toBe(1)
    expect(minimalMerge.entries[0]?.unit).toBe("斤")
    expect(minimalMerge.entries[0]?.currentBalance).toBeUndefined()

    const bareMerge = mergeResourceEntriesByCanonicalKey([
      { item: "木牌", currentHolder: "甲", acquiredChapter: 1, transferHistory: [] },
      { item: "木牌", currentHolder: "乙", acquiredChapter: 1, transferHistory: [] },
    ])
    expect(bareMerge.entries[0]?.unit).toBeUndefined()
    expect(bareMerge.entries[0]?.chapterBalances).toBeUndefined()

    // 2. sliceResourceLedgerAsOf：多条 <= cutoff 快照排序（含 unit 与无 unit）+ 无 stockBalance 的未来流水恢复
    const multiStore: ResourceLedgerStore = {
      lastUpdated: "2026-12-01T00:00:00Z",
      entries: [
        {
          item: "灵砂",
          canonicalKey: "sand",
          currentHolder: "林砚",
          acquiredChapter: 1,
          chapterBalances: {
            "3": { chapterNumber: 3, balance: 30, holder: "苏晚", unit: "两" },
            "1": { chapterNumber: 1, balance: 10, holder: "林砚" },
            "9": { chapterNumber: 9, balance: 90, holder: "王府" },
          },
          transferHistory: [],
        },
        {
          item: "符箓",
          canonicalKey: "talisman",
          currentHolder: "林砚",
          acquiredChapter: 1,
          chapterBalances: {
            "1": { chapterNumber: 1, balance: 2, holder: "林砚" },
            "4": { chapterNumber: 4, balance: 5, holder: "沈舟" },
          },
          transferHistory: [],
        },
        {
          item: "无余额流水物",
          canonicalKey: "nobal",
          currentHolder: "王府",
          acquiredChapter: 1,
          transferHistory: [
            { fromChapter: 3, fromHolder: "甲", toHolder: "林砚" },
            { fromChapter: 1, fromHolder: "", toHolder: "甲" },
            { fromChapter: 9, fromHolder: "林砚", toHolder: "王府" },
          ],
        },
      ],
    }
    const sliced = sliceResourceLedgerAsOf(multiStore, 5)
    expect(sliced.store.entries.find((e) => e.canonicalKey === "sand")?.currentBalance).toBe(30)
    expect(sliced.store.entries.find((e) => e.canonicalKey === "sand")?.unit).toBe("两")
    expect(sliced.store.entries.find((e) => e.canonicalKey === "talisman")?.currentBalance).toBe(5)
    expect(sliced.store.entries.find((e) => e.canonicalKey === "talisman")?.unit).toBeUndefined()
    expect(sliced.store.entries.find((e) => e.canonicalKey === "nobal")?.currentBalance).toBeUndefined()

    // 3. pruneResourceLedgerFutureAfterChapter：多快照排序（有/无 unit）+ chapterBalances 全裁空后回退无 stockBalance 流水
    const prunedMulti = pruneResourceLedgerFutureAfterChapter(
      {
        lastUpdated: "2026-12-01T00:00:00Z",
        entries: [
          {
            item: "灵砂",
            canonicalKey: "sand",
            currentHolder: "王府",
            acquiredChapter: 1,
            chapterBalances: {
              "3": { chapterNumber: 3, balance: 30, holder: "苏晚", unit: "两" },
              "1": { chapterNumber: 1, balance: 10, holder: "林砚" },
              "9": { chapterNumber: 9, balance: 90, holder: "王府" },
            },
            transferHistory: [],
          },
          {
            item: "令牌",
            canonicalKey: "token",
            currentHolder: "王府",
            acquiredChapter: 1,
            chapterBalances: {
              "9": { chapterNumber: 9, balance: 1, holder: "王府" },
            },
            transferHistory: [
              { fromChapter: 2, fromHolder: "", toHolder: "林砚" },
              { fromChapter: 9, fromHolder: "林砚", toHolder: "王府" },
            ],
          },
          {
            item: "无单位快照",
            canonicalKey: "nounit",
            currentHolder: "林砚",
            acquiredChapter: 1,
            chapterBalances: {
              "2": { chapterNumber: 2, balance: 8, holder: "林砚" },
              "1": { chapterNumber: 1, balance: 4, holder: "林砚" },
              "8": { chapterNumber: 8, balance: 16, holder: "林砚" },
            },
            transferHistory: [],
          },
        ],
      },
      5,
      "2026-12-06T00:00:00Z",
    )
    expect(prunedMulti.store.entries.find((e) => e.canonicalKey === "sand")?.unit).toBe("两")
    expect(prunedMulti.store.entries.find((e) => e.canonicalKey === "token")?.currentHolder).toBe("林砚")
    expect(prunedMulti.store.entries.find((e) => e.canonicalKey === "nounit")?.currentBalance).toBe(8)

    // 4. upsertResourceEntryWithCanonicalKey：新插入条目被 pruneFutureAfterChapter=1 裁剪丢弃（entry === null 分支）
    const dropped = upsertResourceEntryWithCanonicalKey(
      { lastUpdated: "2026-12-01T00:00:00Z", entries: [] },
      { item: "未来秘宝", holder: "林砚", chapterNumber: 5, pruneFutureAfterChapter: 1 },
      "2026-12-07T00:00:00Z",
    )
    expect(dropped.store.entries).toHaveLength(0)
    expect(dropped.prunedFutureCount).toBe(1)
  })
})
