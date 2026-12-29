// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { Foreshadowing, ForeshadowingStore } from "./foreshadowing-tracker"
import {
  analyzeForeshadowingDebt,
  classifyForeshadowingDebtItem,
  DEFAULT_ADVANCED_STALE,
  DEFAULT_DENSITY_LIMIT,
  DEFAULT_PLANTED_STALE,
  resolveForeshadowingWatermark,
} from "./foreshadowing-debt"
import * as memoryBarrel from "../memory"

function makeItem(overrides: Partial<Foreshadowing> = {}): Foreshadowing {
  return {
    id: "f1",
    name: "测试伏笔",
    description: "测试描述",
    status: "planted",
    plantedChapter: 1,
    advancedChapters: [],
    relatedCharacters: [],
    relatedEvents: [],
    notes: "",
    ...overrides,
  }
}

describe("foreshadowing-debt SSOT", () => {
  it("re-exports unified debt API and constants via @/lib/novel/memory", () => {
    expect(memoryBarrel.analyzeForeshadowingDebt).toBe(analyzeForeshadowingDebt)
    expect(memoryBarrel.classifyForeshadowingDebtItem).toBe(classifyForeshadowingDebtItem)
    expect(memoryBarrel.resolveForeshadowingWatermark).toBe(resolveForeshadowingWatermark)
    expect(memoryBarrel.DEFAULT_PLANTED_STALE).toBe(DEFAULT_PLANTED_STALE)
    expect(memoryBarrel.DEFAULT_ADVANCED_STALE).toBe(DEFAULT_ADVANCED_STALE)
    expect(memoryBarrel.DEFAULT_DENSITY_LIMIT).toBe(DEFAULT_DENSITY_LIMIT)
  })

  it("resolveForeshadowingWatermark takes max across anchor, planted, advanced, and resolved chapters", () => {
    expect(resolveForeshadowingWatermark([], null)).toBe(1)
    expect(resolveForeshadowingWatermark(undefined, undefined)).toBe(1)
    expect(resolveForeshadowingWatermark([], 0)).toBe(1)
    expect(resolveForeshadowingWatermark([], 12.9)).toBe(12)

    const items: Foreshadowing[] = [
      makeItem({ id: "a", plantedChapter: 4, advancedChapters: [9, 15] }),
      makeItem({ id: "b", status: "resolved", plantedChapter: 2, resolvedChapter: 11 }),
    ]
    // anchor 小于伏笔章节时不应倒退
    expect(resolveForeshadowingWatermark(items, 6)).toBe(15)
    // anchor 大于伏笔章节时取 anchor
    expect(resolveForeshadowingWatermark(items, 20)).toBe(20)
  })

  it("resolveForeshadowingWatermark and analyzeForeshadowingDebt handle null/undefined advancedChapters safely", () => {
    const dirtyItem = {
      ...makeItem({ id: "dirty", status: "advanced", plantedChapter: 2 }),
      advancedChapters: undefined as unknown as number[],
    }
    const nullItem = {
      ...makeItem({ id: "nullAdv", status: "advanced", plantedChapter: 3 }),
      advancedChapters: null as unknown as number[],
    }
    expect(resolveForeshadowingWatermark([dirtyItem, nullItem], 10)).toBe(10)

    const report = analyzeForeshadowingDebt(
      { items: [dirtyItem, nullItem], lastUpdated: "" },
      30,
    )
    expect(report.totalUnresolved).toBe(2)
    expect(report.warningCount).toBe(0)
    expect(report.items.every((item) => item.debtLevel === "normal")).toBe(true)
    expect(report.items.every((item) => item.lastAdvancedChapter === undefined)).toBe(true)

    const emptyStoreReport = analyzeForeshadowingDebt(
      { items: undefined as unknown as Foreshadowing[], lastUpdated: "" },
      10,
    )
    expect(emptyStoreReport.totalUnresolved).toBe(0)
    expect(emptyStoreReport.debtScore).toBe(100)
  })

  it("classifyForeshadowingDebtItem preserves same-chapter advancedChapters and handles all statuses", () => {
    const sameChapterAdv = makeItem({
      id: "same-ch",
      status: "advanced",
      plantedChapter: 1,
      advancedChapters: [1],
    })
    const staleRes = classifyForeshadowingDebtItem(sameChapterAdv, 11)
    expect(staleRes.debtLevel).toBe("warning")
    expect(staleRes.lastAdvancedChapter).toBe(1)
    expect(staleRes.chaptersSinceAdvanced).toBe(10)
    expect(staleRes.staleChapters).toBe(10)

    const freshRes = classifyForeshadowingDebtItem(sameChapterAdv, 10)
    expect(freshRes.debtLevel).toBe("normal")

    const plantedCrit = classifyForeshadowingDebtItem(makeItem({ plantedChapter: 3 }), 8)
    expect(plantedCrit.debtLevel).toBe("critical")
    expect(plantedCrit.chaptersSincePlanted).toBe(5)

    const resolved = classifyForeshadowingDebtItem(
      makeItem({ status: "resolved", plantedChapter: 1, resolvedChapter: 4 }),
      50,
    )
    expect(resolved.debtLevel).toBe("resolved")
    expect(resolved.staleChapters).toBe(0)

    const abandoned = classifyForeshadowingDebtItem(
      makeItem({ status: "abandoned", plantedChapter: 1 }),
      50,
    )
    expect(abandoned.debtLevel).toBe("abandoned")
    expect(abandoned.staleChapters).toBe(0)
  })

  it("analyzeForeshadowingDebt respects custom options.densityLimit instead of hardcoded 5", () => {
    const store: ForeshadowingStore = {
      items: Array.from({ length: 6 }, (_, i) =>
        makeItem({ id: `f-${i}`, plantedChapter: 10, status: "planted" }),
      ),
      lastUpdated: "",
    }
    const defaultReport = analyzeForeshadowingDebt(store, 11)
    expect(defaultReport.debtScore).toBe(98) // 6 - 5 = 1 => -2

    const relaxedReport = analyzeForeshadowingDebt(store, 11, { densityLimit: 10 })
    expect(relaxedReport.debtScore).toBe(100)
    expect(relaxedReport.thresholds.densityLimit).toBe(10)

    const strictReport = analyzeForeshadowingDebt(store, 11, { densityLimit: 2 })
    expect(strictReport.debtScore).toBe(92) // (6 - 2) * 2 = 8 => 92
  })

  it("excludes resolved and abandoned items from debt counts and respects custom stale thresholds", () => {
    const store: ForeshadowingStore = {
      items: [
        makeItem({ id: "p1", status: "planted", plantedChapter: 1 }),
        makeItem({ id: "a1", status: "advanced", plantedChapter: 1, advancedChapters: [4] }),
        makeItem({ id: "r1", status: "resolved", plantedChapter: 1, resolvedChapter: 2 }),
        makeItem({ id: "x1", status: "abandoned", plantedChapter: 1 }),
      ],
      lastUpdated: "",
    }
    const report = analyzeForeshadowingDebt(store, 8, { plantedStale: 7, advancedStale: 4 })
    expect(report.totalUnresolved).toBe(2)
    expect(report.criticalCount).toBe(1)
    expect(report.warningCount).toBe(1)
    expect(report.debtScore).toBe(80)
  })

  it("Issue #112 (#104-1): tags unscheduled legacy hooks as horizon='unscheduled' and separates scheduledCriticalCount from unscheduledCriticalCount", () => {
    const store: ForeshadowingStore = {
      items: [
        makeItem({ id: "legacy-1", status: "planted", plantedChapter: 1 }),
        makeItem({ id: "scheduled-overdue", status: "planted", plantedChapter: 1, horizon: "arc", targetPayoffRange: [15, 20] }),
        makeItem({ id: "epic-dormant", status: "planted", plantedChapter: 1, horizon: "epic", targetPayoffRange: [200, 220] }),
      ],
      lastUpdated: "",
    }
    const report = analyzeForeshadowingDebt(store, 25)
    const legacy = report.items.find((i) => i.id === "legacy-1")
    const scheduled = report.items.find((i) => i.id === "scheduled-overdue")
    const epic = report.items.find((i) => i.id === "epic-dormant")

    expect(legacy?.horizon).toBe("unscheduled")
    expect(scheduled?.horizon).toBe("arc")
    expect(scheduled?.chaptersUntilDue).toBe(-5)
    expect(epic?.horizon).toBe("epic")
    expect(epic?.debtLevel).toBe("normal")

    expect(report.criticalCount).toBe(2)
    expect(report.scheduledCriticalCount).toBe(1)
    expect(report.unscheduledCount).toBe(1)
    expect(report.unscheduledCriticalCount).toBe(1)
  })
})
