// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ResourceFlowEvent } from "../canon/numeric-fact-checker"

const { extractResourceFlowEventsMock } = vi.hoisted(() => ({
  extractResourceFlowEventsMock: vi.fn<
    (text: string, chapter: number, knownSubjects?: readonly string[]) => ResourceFlowEvent[]
  >(),
}))

vi.mock("../canon/numeric-fact-checker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/numeric-fact-checker")>()
  return {
    ...actual,
    extractResourceFlowEvents: (
      text: string,
      chapter: number,
      knownSubjects?: readonly string[],
    ) => extractResourceFlowEventsMock(text, chapter, knownSubjects),
  }
})

import {
  reconcileResourceLedgerAcrossChapters,
  resourceLedgerToContextText,
  type ResourceLedgerStore,
} from "./resource-ledger"

beforeEach(() => {
  extractResourceFlowEventsMock.mockReset()
  extractResourceFlowEventsMock.mockReturnValue([])
})

describe("resource-ledger coverage branches", () => {
  it("resourceLedgerToContextText 覆盖含结余（有/无 unit）与无结余分支", () => {
    const store: ResourceLedgerStore = {
      lastUpdated: "2026-01-01T00:00:00.000Z",
      entries: [
        {
          item: "灵石",
          currentHolder: "林澈",
          acquiredChapter: 1,
          transferHistory: [],
          currentBalance: 12,
          unit: "枚",
        },
        {
          item: "令牌",
          currentHolder: "苏晴",
          acquiredChapter: 2,
          transferHistory: [],
          currentBalance: 3,
        },
      ],
    }

    const text = resourceLedgerToContextText(store)
    expect(text).toContain("灵石：持有者 林澈（第1章获得），结余 12枚")
    expect(text).toContain("令牌：持有者 苏晴（第2章获得），结余 3")
  })

  it("reconcileResourceLedgerAcrossChapters 覆盖 storeToFlowEvents 全回退分支与对象入参", () => {
    const store: ResourceLedgerStore = {
      lastUpdated: "2026-01-01T00:00:00.000Z",
      entries: [
        {
          item: "银两",
          currentHolder: "韩立",
          acquiredChapter: 1,
          unit: "两",
          transferHistory: [
            // 非 stock/gain/loss -> continue
            { fromChapter: 1, fromHolder: "甲", toHolder: "韩立", kind: "transfer" },
            { fromChapter: 1, fromHolder: "甲", toHolder: "韩立" },
            // stock 缺 stockBalance，回退 Math.abs(delta)
            { fromChapter: 1, fromHolder: "", toHolder: "", kind: "stock", delta: -10 },
            // gain 缺 delta，回退 0；unit 缺省回退 entry.unit
            { fromChapter: 2, fromHolder: "", toHolder: "", kind: "gain" },
            // loss 走 -amount
            { fromChapter: 2, fromHolder: "", toHolder: "韩立", kind: "loss", delta: 4, unit: "两" },
            // 第 2 章盘点 6 两：10 + 0 - 4 = 6（平衡）
            { fromChapter: 2, fromHolder: "", toHolder: "韩立", kind: "stock", stockBalance: 6 },
          ],
        },
        {
          item: "无名筹码",
          currentHolder: "",
          acquiredChapter: 1,
          transferHistory: [
            // subject 回退 "未知"，stock 缺 stockBalance 且缺 delta -> 0，unit 缺省回退 ""
            { fromChapter: 1, fromHolder: "", toHolder: "", kind: "stock" },
          ],
        },
      ],
    }

    // 传入 ResourceLedgerReconcileInput（非数组、非 ResourceLedgerStore），且省略 normalized.knownSubjects 回退第二参数
    const result = reconcileResourceLedgerAcrossChapters({ store, chapters: [] }, ["韩立"])
    expect(result.ok).toBe(true)
    expect(result.checkedPairs).toBe(1)
    expect(result.balancedPairs).toBe(1)
    expect(result.updatedStore).toBe(store)
  })

  it("foldFlowEventsIntoStore 覆盖 resource===unit 命名回退与既有条目无 currentBalance 时累加", () => {
    const baseStore: ResourceLedgerStore = {
      lastUpdated: "2026-01-01T00:00:00.000Z",
      entries: [
        {
          item: "两库存",
          currentHolder: "林澈",
          acquiredChapter: 1,
          transferHistory: [],
          // 刻意省略 currentBalance，覆盖 (entry.currentBalance ?? 0) + ev.delta
        },
      ],
    }

    extractResourceFlowEventsMock.mockReturnValueOnce([
      {
        chapter: 2,
        offset: 0,
        subject: "林澈",
        resource: "两",
        unit: "两",
        kind: "gain",
        amount: 5,
        delta: 5,
        rawValue: "5",
        evidence: "林澈得了5两",
      },
    ])

    const res = reconcileResourceLedgerAcrossChapters(
      {
        store: baseStore,
        chapters: [{ chapter: 2, text: "林澈得了5两。" }],
      },
      ["林澈"],
    )

    expect(extractResourceFlowEventsMock).toHaveBeenCalledWith("林澈得了5两。", 2, ["林澈"])
    expect(res.ok).toBe(true)
    const entry = res.updatedStore.entries.find((e) => e.item === "两库存")
    expect(entry?.currentBalance).toBe(5)
    expect(entry?.lastAuditedChapter).toBe(2)
    expect(entry?.transferHistory).toHaveLength(1)
  })
})
