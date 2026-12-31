// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { Foreshadowing, ForeshadowingStore } from "./foreshadowing-tracker"
import {
  analyzeForeshadowingDebt,
  auditResolvedForeshadowingQuality,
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

describe("auditResolvedForeshadowingQuality (Issue #214.4)", () => {
  it("scores well-echoed, evidence-backed, high-emotion-peak long-span payoff as S grade", () => {
    const store: ForeshadowingStore = {
      lastUpdated: "",
      items: [
        makeItem({
          id: "f-masterpiece",
          name: "青铜古匣的真容",
          description: "埋于第一章的青铜古匣秘密",
          status: "resolved",
          plantedChapter: 1,
          advancedChapters: [15, 32, 48],
          resolvedChapter: 60,
          relatedCharacters: ["林渊", "苏晚"],
          relatedEvents: ["断崖开匣"],
        }),
        makeItem({
          id: "f-active-ignored",
          name: "未结案伏笔",
          status: "planted",
          plantedChapter: 10,
        }),
      ],
    }

    const report = auditResolvedForeshadowingQuality(store, {
      chapterContents: {
        60: "林渊与苏晚并肩立于断崖之上，终于完成断崖开匣，青铜古匣的真容在雷光中显现。",
      },
      emotionPeaks: {
        60: 92,
      },
    })

    expect(report.resolvedCount).toBe(1)
    expect(report.shallowEchoCount).toBe(0)
    expect(report.lowQualityCount).toBe(0)
    expect(report.averageQualityScore).toBe(100)
    expect(report.gradeDistribution.S).toBe(1)

    const item = report.items[0]!
    expect(item.spanChapters).toBe(59)
    expect(item.midAdvanceCount).toBe(3)
    expect(item.echoDensityScore).toBe(40)
    expect(item.evidenceCoverageScore).toBe(45)
    expect(item.emotionPeakScore).toBe(15)
    expect(item.qualityScore).toBe(100)
    expect(item.grade).toBe("S")
    expect(item.evidenceAvailable).toBe(true)
    expect(item.characterCoverage).toBe(1)
    expect(item.motifCoverage).toBe(1)
    expect(item.emotionPeakNormalized).toBe(0.92)
    expect(item.warnings).toEqual([])
  })

  it("penalizes long-span (>20ch) payoff with empty advancedChapters (shallow_echo), weak evidence, and flat emotion", () => {
    const store: ForeshadowingStore = {
      lastUpdated: "",
      items: [
        makeItem({
          id: "f-rushed",
          name: "龙血玉佩失窃案",
          description: "早期遗失的传家宝",
          status: "resolved",
          plantedChapter: 2,
          advancedChapters: [],
          resolvedChapter: 45,
          relatedCharacters: ["林渊", "赵管事"],
          relatedEvents: ["地牢对质"],
        }),
      ],
    }

    const report = auditResolvedForeshadowingQuality(store, {
      chapterContents: {
        45: "这一章大家在茶馆闲聊了几句无关紧要的天气。",
      },
      emotionPeaks: {
        45: 0.2,
      },
    })

    expect(report.resolvedCount).toBe(1)
    expect(report.shallowEchoCount).toBe(1)
    expect(report.lowQualityCount).toBe(1)

    const item = report.items[0]!
    expect(item.echoDensityScore).toBe(5)
    expect(item.evidenceCoverageScore).toBe(0)
    expect(item.emotionPeakScore).toBe(3)
    expect(item.qualityScore).toBe(8)
    expect(item.grade).toBe("D")
    expect(item.warnings).toEqual(["shallow_echo", "weak_payoff_evidence", "flat_emotion_payoff"])
    expect(item.warningMessages).toHaveLength(3)
  })

  it("supports snapshot-only evidence, sparse_echo, missing_resolved_chapter, missing_resolution_evidence, and 0..10 emotion scale", () => {
    const store: ForeshadowingStore = {
      lastUpdated: "",
      items: [
        makeItem({
          id: "f-sparse",
          name: "断剑残纹",
          status: "resolved",
          plantedChapter: 1,
          advancedChapters: [25],
          resolvedChapter: 85,
          relatedCharacters: ["林渊"],
          relatedEvents: [],
        }),
        makeItem({
          id: "f-missing-ch",
          name: "无结案章号",
          description: "暗河密道 机关锁",
          status: "resolved",
          plantedChapter: 10,
          advancedChapters: [12],
          resolvedChapter: undefined,
          relatedCharacters: [],
          relatedEvents: [],
        }),
        makeItem({
          id: "f-short-clean",
          name: "短线密信",
          status: "resolved",
          plantedChapter: 50,
          advancedChapters: [],
          resolvedChapter: 58,
          relatedCharacters: ["阿七"],
          relatedEvents: [],
        }),
      ],
    }

    const report = auditResolvedForeshadowingQuality(store, {
      chapterSnapshots: {
        85: {
          characters: ["林渊"],
          items: ["断剑残纹"],
          summary: "林渊于古战场重铸断剑残纹",
        },
        58: {
          characters: ["阿七"],
          events: ["拆阅短线密信"],
        },
      },
      emotionPeaks: {
        85: 5.5,
        58: 3,
      },
    })

    expect(report.resolvedCount).toBe(3)

    const sparse = report.items.find((i) => i.id === "f-sparse")!
    expect(sparse.warnings).toContain("sparse_echo")
    expect(sparse.emotionPeakNormalized).toBe(0.55)
    expect(sparse.emotionPeakScore).toBe(10)
    expect(sparse.evidenceCoverageRatio).toBe(1)

    const missingCh = report.items.find((i) => i.id === "f-missing-ch")!
    expect(missingCh.resolvedChapter).toBe(10)
    expect(missingCh.warnings).toEqual(["missing_resolved_chapter", "missing_resolution_evidence"])
    expect(missingCh.evidenceAvailable).toBe(false)
    expect(missingCh.evidenceCoverageScore).toBe(22)
    expect(missingCh.emotionPeakScore).toBe(10)

    const shortClean = report.items.find((i) => i.id === "f-short-clean")!
    expect(shortClean.warnings).toEqual([])
    expect(shortClean.echoDensityScore).toBe(32)
    expect(shortClean.evidenceCoverageScore).toBe(45)
    expect(shortClean.emotionPeakScore).toBe(8)
    expect(shortClean.qualityScore).toBe(85)
    expect(shortClean.grade).toBe("A")
  })

  it("handles empty or non-resolved stores gracefully and falls back to description motifs when name is short", () => {
    const empty = auditResolvedForeshadowingQuality({ items: [], lastUpdated: "" })
    expect(empty.resolvedCount).toBe(0)
    expect(empty.averageQualityScore).toBe(0)
    expect(empty.lowQualityCount).toBe(0)
    expect(empty.shallowEchoCount).toBe(0)
    expect(empty.gradeDistribution).toEqual({ S: 0, A: 0, B: 0, C: 0, D: 0 })

    const descFallback = auditResolvedForeshadowingQuality(
      {
        lastUpdated: "",
        items: [
          makeItem({
            id: "f-short-name",
            name: "剑",
            description: "古剑 寒霜剑气 剑冢 密约 余波",
            status: "resolved",
            plantedChapter: 1,
            advancedChapters: [3],
            resolvedChapter: 6,
            relatedCharacters: [],
            relatedEvents: [],
          }),
          makeItem({
            id: "f-grade-c",
            name: "隐秘暗记",
            status: "resolved",
            plantedChapter: 1,
            advancedChapters: [],
            resolvedChapter: 10,
            relatedCharacters: ["甲", "乙"],
            relatedEvents: ["密室暗号"],
          }),
        ],
      },
      {
        chapterContents: {
          6: "古剑挥出寒霜剑气，剑冢之中密约重现。",
          10: "甲独自推开门，其余线索并未提及。",
        },
        emotionPeaks: {
          6: 0.5,
          10: 0.5,
        },
      },
    )

    const shortNameRes = descFallback.items.find((i) => i.id === "f-short-name")!
    expect(shortNameRes.motifCoverage).toBe(1)
    expect(shortNameRes.grade).toBe("S")

    const gradeCRes = descFallback.items.find((i) => i.id === "f-grade-c")!
    expect(gradeCRes.grade).toBe("C")
    expect(gradeCRes.warnings).toContain("weak_payoff_evidence")
  })
})
