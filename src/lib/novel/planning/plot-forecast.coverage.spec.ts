// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { SubplotBoardStore } from "./subplot-board"
import {
  forecastBranches,
  forecastFutureBranches,
  forecastResultsToContextText,
  type ForecastBranch,
} from "./plot-forecast"

function makeStore(): SubplotBoardStore {
  return {
    version: 1,
    updatedAt: "2026-12-01T00:00:00Z",
    items: [
      {
        id: "sp-resolved-no-ch",
        title: "已回收无章号支线",
        status: "resolved",
        startChapter: 1,
        relatedCharacters: ["林澈"],
      },
      {
        id: "sp-active",
        title: "雾港密钥",
        status: "active",
        startChapter: 3,
        targetResolutionChapter: 10,
        relatedCharacters: ["苏璃"],
      },
      {
        id: "sp-paused-min",
        title: "断桥旧案",
        status: "paused",
        startChapter: 5,
      },
    ],
  } as unknown as SubplotBoardStore
}

describe("plot-forecast (Wave 30 branch coverage)", () => {
  it("forecastBranches 覆盖 resolvedChapter 缺省回退 ?", () => {
    const store = makeStore()
    const results = forecastBranches(store, [
      { id: "b1", subplotId: "sp-resolved-no-ch", direction: "强行重启", projectedChapter: 6 },
    ])
    expect(results[0]?.verdict).toBe("revise")
    expect(results[0]?.risks[0]?.message).toContain("第 ? 章回收")
  })

  it("forecastFutureBranches 覆盖空分支、单分支自动补齐（有/无概率与哈希实体）、超 5 条缺省概率排序与 error 风险权重惩罚", () => {
    const store = makeStore()

    // 空输入
    const empty = forecastFutureBranches(store, [])
    expect(empty).toEqual({
      branches: [],
      staleCount: 0,
      highRiskCount: 0,
      truncated: false,
      summary: "无候选推演分支。",
    })

    // 单分支含 probability / sourceReceiptHash / canonEntities -> 自动补齐保守分支并透传元数据
    const paddedWithMeta = forecastFutureBranches(
      store,
      [
        {
          id: "solo-meta",
          subplotId: "sp-active",
          direction: "提前揭秘",
          projectedChapter: 8,
          probability: 0.7,
          sourceReceiptHash: "hash-v1",
          canonEntities: ["雾港"],
        },
      ],
      {
        canonChange: {
          currentCanonReceiptHash: "hash-v2",
        },
      },
    )
    expect(paddedWithMeta.branches).toHaveLength(2)
    expect(paddedWithMeta.staleCount).toBe(2)
    expect(paddedWithMeta.branches[1]?.branchId).toBe("solo-meta-conservative")
    expect(paddedWithMeta.branches[1]?.staleReason).toContain("收据哈希已变更")

    // 单分支无 probability / 无 hash / 无 canonEntities -> 走默认值 0.35 与空展开
    const paddedBare = forecastFutureBranches(store, [
      { id: "solo-bare", subplotId: "sp-active", direction: "常规推进", projectedChapter: 7 },
    ])
    expect(paddedBare.branches).toHaveLength(2)
    expect(paddedBare.branches[1]?.branchId).toBe("solo-bare-conservative")

    // 6 条分支含缺省 probability，触发截断排序 ?? 0.5 双侧；同时包含缺失支线 (error -> revise -> penalty 0.5 & score 0.45)
    const sixBranches: ForecastBranch[] = [
      { id: "c1", subplotId: "sp-missing", direction: "幽灵线", projectedChapter: 6, probability: 0.9 },
      { id: "c2", subplotId: "sp-paused-min", direction: "暂停线", projectedChapter: 7 },
      { id: "c3", subplotId: "sp-active", direction: "无概率A", projectedChapter: 8 },
      { id: "c4", subplotId: "sp-active", direction: "高概率", projectedChapter: 9, probability: 0.8 },
      { id: "c5", subplotId: "sp-active", direction: "低概率", projectedChapter: 10, probability: 0.1 },
      { id: "c6", subplotId: "sp-active", direction: "无概率B", projectedChapter: 11 },
    ]
    const report = forecastFutureBranches(store, sixBranches)
    expect(report.truncated).toBe(true)
    expect(report.branches).toHaveLength(5)
    const ghost = report.branches.find((b) => b.branchId === "c1")
    expect(ghost?.verdict).toBe("revise")
    expect(ghost?.conflictRiskScore).toBe(0.45)
    expect(report.highRiskCount).toBeGreaterThanOrEqual(1)

    const ctx = forecastResultsToContextText(report.branches)
    expect(ctx).toContain("需修订")
    expect(ctx).toContain("错误:")
  })

  it("evaluateCanonStale 覆盖哈希一致/缺省、changedEntities 缺省与无 subplot 回退、changedChapters 窗口内外边界", () => {
    const store = makeStore()

    // 哈希一致不触发 -> 检查 changedEntities（缺失 subplot 覆盖 relatedCharacters ?? [] 与 title falsy）
    const entityReport = forecastFutureBranches(
      store,
      [
        {
          id: "e-miss",
          subplotId: "non-existent",
          direction: "无支线无实体",
          projectedChapter: 8,
          sourceReceiptHash: "same-hash",
        },
        {
          id: "e-paused-no-chars",
          subplotId: "sp-paused-min",
          direction: "无 relatedCharacters 但标题命中",
          projectedChapter: 8,
          sourceReceiptHash: "same-hash",
        },
      ],
      {
        autoPadToMin: false,
        canonChange: {
          currentCanonReceiptHash: "same-hash",
          changedEntities: ["断桥旧案"],
          changedChapters: [6],
        },
      },
    )
    expect(entityReport.branches[0]?.staleByCanonChange).toBe(false)
    expect(entityReport.branches[1]?.staleByCanonChange).toBe(true)
    expect(entityReport.branches[1]?.staleReason).toContain("断桥旧案")

    // changedChapters 边界：前章 < startChapter 与后章 > projectedChapter 不触发；窗口内触发
    const chOutReport = forecastFutureBranches(
      store,
      [
        { id: "w-out", subplotId: "sp-active", direction: "窗口外", projectedChapter: 6 },
        { id: "w-in", subplotId: "sp-active", direction: "窗口内", projectedChapter: 12 },
      ],
      {
        canonChange: {
          currentCanonReceiptHash: "only-current-no-branch-hash",
          changedChapters: [1, 10],
        },
      },
    )
    expect(chOutReport.branches[0]?.staleByCanonChange).toBe(false)
    expect(chOutReport.branches[1]?.staleByCanonChange).toBe(true)
    expect(chOutReport.branches[1]?.staleReason).toContain("前章正史变更")
  })
})
