// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  FORESHADOWING_HORIZONS,
  FORESHADOWING_MAX_CHAPTER,
  sanitizeForeshadowingItem,
  type Foreshadowing,
  type ForeshadowingHorizon,
  type ForeshadowingStore,
} from "./foreshadowing-tracker"
import {
  analyzeForeshadowingDebt,
  buildUpcomingForeshadowingCalendar,
  classifyForeshadowingDebtItem,
  HORIZON_STALE_DEFAULTS,
} from "./foreshadowing-debt"

function makeHook(overrides: Partial<Foreshadowing> = {}): Foreshadowing {
  return {
    id: "hook-1",
    name: "测试伏笔",
    description: "长线伏笔描述",
    status: "planted",
    plantedChapter: 1,
    advancedChapters: [],
    relatedCharacters: [],
    relatedEvents: [],
    notes: "",
    ...overrides,
  }
}

describe("Issue #104-1: Multi-Tier Foreshadowing Calendar & Stale False-Positive Fix", () => {
  describe("legacy unannotated backward compatibility", () => {
    it("retains 5-chapter planted critical and 10-chapter advanced warning thresholds", () => {
      const planted = makeHook({ id: "legacy-p", status: "planted", plantedChapter: 10 })
      expect(classifyForeshadowingDebtItem(planted, 14).debtLevel).toBe("normal")
      expect(classifyForeshadowingDebtItem(planted, 15).debtLevel).toBe("critical")
      expect(classifyForeshadowingDebtItem(planted, 15).chaptersUntilDue).toBeUndefined()

      const advanced = makeHook({
        id: "legacy-a",
        status: "advanced",
        plantedChapter: 1,
        advancedChapters: [10],
      })
      expect(classifyForeshadowingDebtItem(advanced, 19).debtLevel).toBe("normal")
      expect(classifyForeshadowingDebtItem(advanced, 20).debtLevel).toBe("warning")
    })
  })

  describe("epic & long-horizon stale false-positive suppression", () => {
    it("keeps epic hook [280, 295] normal at Ch.63, warning at Ch.276, critical at Ch.296", () => {
      const epicHook = makeHook({
        id: "epic-seal",
        name: "九幽封印真相",
        status: "planted",
        plantedChapter: 1,
        horizon: "epic",
        targetVolume: 6,
        targetPayoffRange: [280, 295],
      })

      const atCh63 = classifyForeshadowingDebtItem(epicHook, 63)
      expect(atCh63.debtLevel).toBe("normal")
      expect(atCh63.horizon).toBe("epic")
      expect(atCh63.targetPayoffRange).toEqual([280, 295])
      expect(atCh63.chaptersUntilDue).toBe(217)
      expect(atCh63.staleChapters).toBe(0)

      const reportAtCh63 = analyzeForeshadowingDebt(
        { items: [epicHook], lastUpdated: "" },
        63,
      )
      expect(reportAtCh63.criticalCount).toBe(0)
      expect(reportAtCh63.warningCount).toBe(0)
      expect(reportAtCh63.debtScore).toBe(100)
      expect(reportAtCh63.items[0].horizon).toBe("epic")
      expect(reportAtCh63.items[0].chaptersUntilDue).toBe(217)

      // 进入 5 章临近窗（280 - 5 = 275）
      expect(classifyForeshadowingDebtItem(epicHook, 274).debtLevel).toBe("normal")
      const atCh276 = classifyForeshadowingDebtItem(epicHook, 276)
      expect(atCh276.debtLevel).toBe("warning")
      expect(atCh276.chaptersUntilDue).toBe(4)

      // 回收窗内仍为 warning 且倒计时为 0
      const atCh290 = classifyForeshadowingDebtItem(epicHook, 290)
      expect(atCh290.debtLevel).toBe("warning")
      expect(atCh290.chaptersUntilDue).toBe(0)

      // 越过 payoffEnd(295) 后升级为 critical
      const atCh296 = classifyForeshadowingDebtItem(epicHook, 296)
      expect(atCh296.debtLevel).toBe("critical")
      expect(atCh296.chaptersUntilDue).toBe(-1)
      expect(atCh296.staleChapters).toBe(1)
    })

    it("uses HORIZON_STALE_DEFAULTS when only horizon is annotated and suppresses 5/10-ch false positives", () => {
      expect(FORESHADOWING_HORIZONS).toEqual(["micro", "arc", "volume", "epic"])
      expect(HORIZON_STALE_DEFAULTS).toEqual({
        micro: { plantedStale: 5, advancedStale: 10 },
        arc: { plantedStale: 20, advancedStale: 30 },
        volume: { plantedStale: 45, advancedStale: 60 },
        epic: { plantedStale: 120, advancedStale: 150 },
      })

      const arcHook = makeHook({ id: "arc-1", plantedChapter: 1, horizon: "arc" })
      const volumeHook = makeHook({
        id: "vol-1",
        status: "advanced",
        plantedChapter: 1,
        advancedChapters: [10],
        horizon: "volume",
      })
      const epicOnly = makeHook({ id: "epic-only", plantedChapter: 1, horizon: "epic" })

      // analyzeForeshadowingDebt 默认透传 { plantedStale: 5, advancedStale: 10 }，但长跨度仍不误报
      const reportCh18 = analyzeForeshadowingDebt(
        { items: [arcHook, volumeHook, epicOnly], lastUpdated: "" },
        18,
      )
      expect(reportCh18.criticalCount).toBe(0)
      expect(reportCh18.warningCount).toBe(0)

      expect(classifyForeshadowingDebtItem(arcHook, 20).debtLevel).toBe("normal")
      expect(classifyForeshadowingDebtItem(arcHook, 21).debtLevel).toBe("critical")

      expect(classifyForeshadowingDebtItem(volumeHook, 69).debtLevel).toBe("normal")
      expect(classifyForeshadowingDebtItem(volumeHook, 70).debtLevel).toBe("warning")

      expect(classifyForeshadowingDebtItem(epicOnly, 120).debtLevel).toBe("normal")
      expect(classifyForeshadowingDebtItem(epicOnly, 121).debtLevel).toBe("critical")
    })
  })

  describe("nextTouchChapter progressive escalation", () => {
    it("transitions normal -> warning (within 5 chapters) -> critical (past target)", () => {
      const hook = makeHook({
        id: "touch-1",
        status: "planted",
        plantedChapter: 5,
        horizon: "arc",
        nextTouchChapter: 50,
      })

      const dormant = classifyForeshadowingDebtItem(hook, 44)
      expect(dormant.debtLevel).toBe("normal")
      expect(dormant.nextTouchChapter).toBe(50)
      expect(dormant.chaptersUntilDue).toBe(6)

      const approaching = classifyForeshadowingDebtItem(hook, 45)
      expect(approaching.debtLevel).toBe("warning")
      expect(approaching.chaptersUntilDue).toBe(5)

      const onTarget = classifyForeshadowingDebtItem(hook, 50)
      expect(onTarget.debtLevel).toBe("warning")
      expect(onTarget.chaptersUntilDue).toBe(0)

      const overdue = classifyForeshadowingDebtItem(hook, 51)
      expect(overdue.debtLevel).toBe("critical")
      expect(overdue.chaptersUntilDue).toBe(-1)
      expect(overdue.staleChapters).toBe(1)
    })
  })

  describe("buildUpcomingForeshadowingCalendar", () => {
    it("buckets overdue, dueSoon (sorted by chaptersUntilDue), dormantLongHorizon, and unscheduled accurately", () => {
      const store: ForeshadowingStore = {
        items: [
          makeHook({
            id: "overdue-severe",
            name: "严重逾期",
            plantedChapter: 10,
            horizon: "arc",
            targetPayoffRange: [240, 250],
          }),
          makeHook({
            id: "overdue-mild",
            name: "轻度逾期",
            plantedChapter: 20,
            horizon: "arc",
            nextTouchChapter: 268,
          }),
          makeHook({
            id: "due-later",
            name: "即将到期-后",
            plantedChapter: 1,
            horizon: "epic",
            targetVolume: 6,
            targetPayoffRange: [280, 295],
          }),
          makeHook({
            id: "due-sooner",
            name: "即将到期-先",
            status: "advanced",
            plantedChapter: 50,
            advancedChapters: [180],
            horizon: "volume",
            nextTouchChapter: 273,
          }),
          makeHook({
            id: "due-inside-window",
            name: "已在回收窗内",
            plantedChapter: 100,
            horizon: "volume",
            targetPayoffRange: [265, 275],
          }),
          makeHook({
            id: "dormant-epic",
            name: "远期史诗休眠",
            plantedChapter: 1,
            horizon: "epic",
            targetVolume: 9,
            targetPayoffRange: [450, 480],
          }),
          makeHook({
            id: "unscheduled-legacy",
            name: "无排期旧伏笔",
            plantedChapter: 12,
          }),
          makeHook({
            id: "resolved-ignored",
            name: "已回收忽略",
            status: "resolved",
            plantedChapter: 1,
            resolvedChapter: 30,
            targetPayoffRange: [20, 40],
          }),
          makeHook({
            id: "abandoned-ignored",
            name: "已废弃忽略",
            status: "abandoned",
            plantedChapter: 2,
            nextTouchChapter: 271,
          }),
        ],
        lastUpdated: "2026-12-28T00:00:00Z",
      }

      const calendar = buildUpcomingForeshadowingCalendar(store, 270, 15)

      expect(calendar.currentChapter).toBe(270)
      expect(calendar.aheadChapters).toBe(15)
      expect(calendar.activeTotal).toBe(7)
      expect(calendar.overdueCount).toBe(2)
      expect(calendar.dueSoonCount).toBe(3)
      expect(calendar.dormantLongHorizonCount).toBe(1)
      expect(calendar.unscheduledCount).toBe(1)

      // overdue 按最严重逾期优先排序
      expect(calendar.overdue.map((e) => e.id)).toEqual(["overdue-severe", "overdue-mild"])
      expect(calendar.overdue[0].chaptersUntilDue).toBe(-20)
      expect(calendar.overdue[0].debtLevel).toBe("critical")
      expect(calendar.overdue[1].chaptersUntilDue).toBe(-2)

      // dueSoon 按 chaptersUntilDue 升序排序
      expect(calendar.dueSoon.map((e) => e.id)).toEqual([
        "due-inside-window",
        "due-sooner",
        "due-later",
      ])
      expect(calendar.dueSoon.map((e) => e.chaptersUntilDue)).toEqual([0, 3, 10])
      expect(calendar.dueSoon[2].targetVolume).toBe(6)

      // dormantLongHorizon 零告警
      expect(calendar.dormantLongHorizon.map((e) => e.id)).toEqual(["dormant-epic"])
      expect(calendar.dormantLongHorizon[0].debtLevel).toBe("normal")
      expect(calendar.dormantLongHorizon[0].chaptersUntilDue).toBe(180)

      // unscheduled
      expect(calendar.unscheduled.map((e) => e.id)).toEqual(["unscheduled-legacy"])
      expect(calendar.unscheduled[0].chaptersUntilDue).toBeUndefined()
    })
  })

  describe("sanitizeForeshadowingItem multi-tier schedule clamping", () => {
    it("clamps targetPayoffRange to [1, FORESHADOWING_MAX_CHAPTER], enforces min <= max, and clamps positive ints", () => {
      const clamped = sanitizeForeshadowingItem(
        makeHook({
          horizon: "volume",
          targetVolume: 3.9,
          targetPayoffRange: [500_000, -10],
          nextTouchChapter: 1e9,
        }),
      )
      expect(clamped.horizon).toBe("volume")
      expect(clamped.targetVolume).toBe(3)
      expect(clamped.targetPayoffRange).toEqual([1, FORESHADOWING_MAX_CHAPTER])
      expect(clamped.nextTouchChapter).toBe(FORESHADOWING_MAX_CHAPTER)

      const reversed = sanitizeForeshadowingItem(
        makeHook({
          horizon: "epic",
          targetPayoffRange: [295.7, 280.2],
          nextTouchChapter: 120.8,
        }),
      )
      expect(reversed.targetPayoffRange).toEqual([280, 295])
      expect(reversed.nextTouchChapter).toBe(120)
    })

    it("strips invalid horizon, targetVolume, targetPayoffRange, and nextTouchChapter", () => {
      const dirty = sanitizeForeshadowingItem({
        ...makeHook(),
        horizon: "invalid-tier" as unknown as ForeshadowingHorizon,
        targetVolume: 0,
        targetPayoffRange: [Number.NaN, 50] as [number, number],
        nextTouchChapter: -3,
      })

      expect("horizon" in dirty).toBe(false)
      expect("targetVolume" in dirty).toBe(false)
      expect("targetPayoffRange" in dirty).toBe(false)
      expect("nextTouchChapter" in dirty).toBe(false)

      const wrongLength = sanitizeForeshadowingItem({
        ...makeHook(),
        targetPayoffRange: [10] as unknown as [number, number],
        targetVolume: Number.POSITIVE_INFINITY,
        nextTouchChapter: Number.NaN,
      })
      expect("targetPayoffRange" in wrongLength).toBe(false)
      expect("targetVolume" in wrongLength).toBe(false)
      expect("nextTouchChapter" in wrongLength).toBe(false)
    })
  })
})
