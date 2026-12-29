// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { Foreshadowing, ForeshadowingStore } from "@/lib/novel/memory"
import type { NovelReviewResult } from "@/lib/novel/review"
import {
  collectCanonRiskHealth,
  collectForeshadowingHealth,
  type AuditLongformHealthDeps,
  type HealthTriggerBuckets,
} from "./phase3-read-tools-health"

function makeHook(overrides: Partial<Foreshadowing> = {}): Foreshadowing {
  return {
    id: "hook-1",
    name: "测试伏笔",
    description: "伏笔详情",
    status: "planted",
    plantedChapter: 1,
    advancedChapters: [],
    relatedCharacters: [],
    relatedEvents: [],
    notes: "",
    ...overrides,
  }
}

function emptyBuckets(): HealthTriggerBuckets {
  return { p0Triggers: [], p1Triggers: [], p2Triggers: [], degradedSignals: [] }
}

function makeDeps(overrides: Partial<AuditLongformHealthDeps> = {}): AuditLongformHealthDeps {
  return {
    loadForeshadowing: async () => ({ items: [], lastUpdated: "" }),
    loadStatus: async () => null,
    loadSubplotBoard: async () => ({ items: [], lastUpdated: "" }),
    loadEmotionLedger: async () => ({ entries: [], lastUpdated: "" }),
    loadEmotionalArcs: async () => ({ beats: [], lastUpdated: "" }),
    listDrafts: async () => [],
    listChapters: async () => [],
    loadOutlineModel: async () => ({ model: null }),
    runContinuityPreflight: async () => [],
    ...overrides,
  }
}

describe("phase3-read-tools-health — Issue #112 (#104-1) Dual-Track Alignment", () => {
  it("propagates horizon, nextTouchChapter, targetPayoffRange, and chaptersUntilDue into topItems", () => {
    const store: ForeshadowingStore = {
      items: [
        makeHook({
          id: "epic-1",
          name: "九幽封印",
          plantedChapter: 1,
          horizon: "epic",
          nextTouchChapter: 120,
          targetPayoffRange: [280, 295],
        }),
        makeHook({
          id: "arc-overdue",
          name: "账册缺页",
          plantedChapter: 5,
          horizon: "arc",
          nextTouchChapter: 20,
          targetPayoffRange: [20, 25],
        }),
      ],
      lastUpdated: "",
    }
    const buckets = emptyBuckets()
    const summary = collectForeshadowingHealth(store, false, () => true, 30, 10, false, buckets)

    expect(summary.scheduledCriticalCount).toBe(1)
    expect(summary.unscheduledCount).toBe(0)
    expect(buckets.p0Triggers).toEqual(["P0:foreshadowing_critical(1)"])

    const overdueTop = summary.topItems.find((i) => i.id === "arc-overdue")
    expect(overdueTop).toMatchObject({
      horizon: "arc",
      nextTouchChapter: 20,
      targetPayoffRange: [20, 25],
      chaptersUntilDue: -5,
    })

    const epicTop = summary.topItems.find((i) => i.id === "epic-1")
    expect(epicTop).toMatchObject({
      horizon: "epic",
      nextTouchChapter: 120,
      targetPayoffRange: [280, 295],
      chaptersUntilDue: 90,
    })
  })

  it("separates unscheduled legacy hooks (horizon='unscheduled' informational hint) from true overdue P0 triggers", () => {
    const store: ForeshadowingStore = {
      items: [
        makeHook({ id: "legacy-a", name: "旧伏笔A", plantedChapter: 1 }),
        makeHook({ id: "legacy-b", name: "旧伏笔B", plantedChapter: 3 }),
      ],
      lastUpdated: "",
    }
    const buckets = emptyBuckets()
    const summary = collectForeshadowingHealth(store, false, () => true, 60, 10, false, buckets)

    expect(summary.criticalCount).toBe(2)
    expect(summary.scheduledCriticalCount).toBe(0)
    expect(summary.unscheduledCount).toBe(2)
    expect(summary.unscheduledHintCount).toBe(2)
    expect(summary.informationalHint).toContain("horizon=unscheduled")
    expect(summary.topItems.every((i) => i.horizon === "unscheduled")).toBe(true)
    // 存量未排期伏笔不得误触 P0 阻断
    expect(buckets.p0Triggers).toEqual([])
    expect(buckets.p2Triggers).toEqual([])
  })

  it("aligns canonRisk to multi-horizon rules so epic/volume hooks at Ch.60 do not lock overallStatus='watch'", async () => {
    const store: ForeshadowingStore = {
      items: [
        makeHook({
          id: "epic-seal",
          name: "史诗主线封印",
          plantedChapter: 1,
          horizon: "epic",
          targetPayoffRange: [280, 295],
        }),
        makeHook({
          id: "legacy-unscheduled",
          name: "存量无排期线索",
          plantedChapter: 2,
        }),
      ],
      lastUpdated: "",
    }
    const rawFindings: NovelReviewResult[] = [
      {
        severity: "warning",
        type: "consistency_mechanical",
        message: "伏笔「史诗主线封印」已 59 章未收，判定为没收候选（第1章埋设）",
        evidence: "confiscated:epic-seal",
        relatedMemory: "",
        suggestion: "",
      },
      {
        severity: "error",
        type: "consistency_mechanical",
        message: "foreshadowing 存量无排期线索 逾期未回收 (debtLevel critical, planted 2, current 60)",
        evidence: "foreshadowing:legacy-unscheduled",
        relatedMemory: "",
        suggestion: "",
      },
    ]

    const buckets = emptyBuckets()
    const summary = await collectCanonRiskHealth(
      "/proj",
      60,
      false,
      () => true,
      10,
      true,
      makeDeps(),
      buckets,
      { rawFindings, prefetchedSources: { foreshadowing: store } },
    )

    // epic 伏笔在 Ch.60 远未到期，flat 阈值没收告警被过滤；unscheduled 存量降级为 info，不锁死 P0/P1
    expect(summary.p0Blocked).toBe(false)
    expect(summary.errorCount).toBe(0)
    expect(summary.warningCount).toBe(0)
    expect(summary.infoCount).toBe(1)
    expect(buckets.p0Triggers).toEqual([])
    expect(buckets.p1Triggers).toEqual([])
  })

  it("preserves genuine dead-character confiscation and truly overdue scheduled hooks in canonRisk", async () => {
    const store: ForeshadowingStore = {
      items: [
        makeHook({
          id: "epic-dead-char",
          name: "亡者遗嘱",
          plantedChapter: 1,
          horizon: "epic",
          targetPayoffRange: [280, 295],
          relatedCharacters: ["老周"],
        }),
        makeHook({
          id: "arc-overdue",
          name: "逾期卷内伏笔",
          plantedChapter: 5,
          horizon: "arc",
          targetPayoffRange: [20, 25],
        }),
      ],
      lastUpdated: "",
    }
    const rawFindings: NovelReviewResult[] = [
      {
        severity: "warning",
        type: "consistency_mechanical",
        message: "伏笔「亡者遗嘱」关联角色已死亡，判定为没收候选（第1章埋设）",
        evidence: "confiscated:epic-dead-char",
        relatedMemory: "",
        suggestion: "",
      },
      {
        severity: "error",
        type: "consistency_mechanical",
        message: "foreshadowing 逾期卷内伏笔 逾期未回收 (debtLevel critical, planted 5, current 60)",
        evidence: "foreshadowing:arc-overdue",
        relatedMemory: "",
        suggestion: "",
      },
    ]

    const loadForeshadowingSpy = vi.fn(async () => store)
    const buckets = emptyBuckets()
    const summary = await collectCanonRiskHealth(
      "/proj",
      60,
      false,
      () => true,
      10,
      true,
      makeDeps({ loadForeshadowing: loadForeshadowingSpy }),
      buckets,
      { rawFindings },
    )

    expect(loadForeshadowingSpy).toHaveBeenCalledTimes(1)
    expect(summary.p0Blocked).toBe(true)
    expect(summary.errorCount).toBe(1)
    expect(summary.warningCount).toBe(1)
    expect(buckets.p0Triggers).toEqual(["P0:canon_risk_errors(1)"])
  })
})
