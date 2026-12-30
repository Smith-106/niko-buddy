// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import {
  formatPrepareWriteSidecarsPrompt,
  runPrepareWriteSidecars,
  type PrepareWriteSidecarDeps,
} from "./prepare-write-sidecar-runner"

function makeEmptyDeps(): PrepareWriteSidecarDeps {
  return {
    scanMacroFatigue: vi.fn(async () => ({
      analyzedChapterCount: 0,
      windowChapters: 10,
      chapterRange: null,
      fatigueScore: 0,
      riskLevel: "low",
      cooldownBlacklist: [],
      openingCliches: [],
      phraseSpikes: [],
      hookAnalysis: {
        recentHooks: [],
        streakType: null,
        streakCount: 0,
        dominantType: null,
        dominantRatio: 0,
        diversityScore: 1,
        warnings: [],
      },
      warnings: [],
    })) as unknown as PrepareWriteSidecarDeps["scanMacroFatigue"],
    loadForeshadowingCalendar: vi.fn(async () => ({
      currentChapter: 5,
      aheadChapters: 5,
      overdue: [],
      dueSoon: [],
      dormantLongHorizon: [],
      unscheduled: [],
      activeTotal: 0,
      overdueCount: 0,
      dueSoonCount: 0,
      dormantLongHorizonCount: 0,
      unscheduledCount: 0,
    })),
    auditPacingCadence: vi.fn(async () => ({
      chapterNumber: 5,
      metrics: {
        currentVolumeNumber: null,
        observedChapterCount: 0,
        consecutiveHighTension: 0,
        consecutiveCalm: 0,
        chaptersSinceLastClimax: 0,
      },
      trippedFuses: [],
      nextVolumeExplorationTrigger: { triggered: false },
      warnings: [],
    })) as unknown as PrepareWriteSidecarDeps["auditPacingCadence"],
    suggestCastCallbacks: vi.fn(async () => ({
      currentChapter: 5,
      minAbsenceChapters: 5,
      maxSuggestions: 5,
      targetPeakLabel: null,
      suggestions: [],
      locationCallbacks: [],
      degradedSources: [],
      peakTransitionUpcoming: false,
      chaptersToNextVolume: null,
      nextVolumeNumber: null,
      nextVolumeTitle: null,
      nextVolumeStartChapter: null,
    })),
  }
}

describe("prepare-write-sidecar-runner (#171.1b)", () => {
  it("空库场景下静默省略全部空雷达，formatPrepareWriteSidecarsPrompt 返回空串", async () => {
    const res = await runPrepareWriteSidecars("/proj", 5, makeEmptyDeps())
    expect(res.sidecars).toEqual({})
    expect(res.degradedSidecars).toEqual([])
    expect(res.warnings).toEqual([])
    expect(formatPrepareWriteSidecarsPrompt(res)).toBe("")
  })

  it("确定性聚合 3 写前雷达与伏笔日历，并渲染非空只读提示词摘要", async () => {
    const deps: PrepareWriteSidecarDeps = {
      ...makeEmptyDeps(),
      scanMacroFatigue: vi.fn(async () => ({
        analyzedChapterCount: 4,
        windowChapters: 10,
        chapterRange: [8, 11],
        fatigueScore: 76,
        riskLevel: "high",
        cooldownBlacklist: [
          { term: "嘴角勾起一抹冷笑", source: "phrase_spike", reason: "近4章高频复现", suggestedCooldownChapters: 3 },
        ],
        openingCliches: [],
        phraseSpikes: [],
        hookAnalysis: {
          recentHooks: [],
          streakType: "cliffhanger",
          streakCount: 3,
          dominantType: "cliffhanger",
          dominantRatio: 0.75,
          diversityScore: 0.25,
          warnings: ["连续3章使用同类断章钩子"],
        },
        warnings: ["连续3章使用同类断章钩子"],
      })) as unknown as PrepareWriteSidecarDeps["scanMacroFatigue"],
      loadForeshadowingCalendar: vi.fn(async () => ({
        currentChapter: 12,
        aheadChapters: 5,
        overdue: [
          {
            id: "fs-1",
            name: "青铜钥匙来历",
            description: "旧屋密室中的青铜钥匙指向北方密信",
            status: "planted" as const,
            plantedChapter: 2,
            dueStart: 8,
            dueEnd: 10,
            debtLevel: "critical" as const,
            bucket: "overdue" as const,
          },
        ],
        dueSoon: [],
        dormantLongHorizon: [],
        unscheduled: [],
        activeTotal: 1,
        overdueCount: 1,
        dueSoonCount: 0,
        dormantLongHorizonCount: 0,
        unscheduledCount: 0,
      })),
      suggestCastCallbacks: vi.fn(async () => ({
        currentChapter: 12,
        minAbsenceChapters: 5,
        maxSuggestions: 5,
        targetPeakLabel: null,
        suggestions: [
          {
            characterName: "沈砚",
            lastSeenChapter: 4,
            absentChapters: 8,
            currentLocation: "临江旧驿",
            status: "潜伏",
            score: 0.9,
            scoreBreakdown: {
              absenceWeight: 0.4,
              intimacyWeight: 0.2,
              unresolvedHookWeight: 0.2,
              targetPeakRelevanceWeight: 0.1,
            },
            encounterCount: 3,
            distinctCompanions: 2,
            keyRelationships: ["林远"],
            unresolvedForeshadowings: [],
            unresolvedSubplots: [],
            targetPeakMatches: [],
            suggestedCausalBridge: "可借密信线索在临江旧驿重新汇合",
          },
        ],
        locationCallbacks: [],
        degradedSources: [],
        peakTransitionUpcoming: true,
        chaptersToNextVolume: 2,
        nextVolumeNumber: 2,
        nextVolumeTitle: "北境风云",
        nextVolumeStartChapter: 14,
      })),
    }

    const res = await runPrepareWriteSidecars("/proj", 12, deps)
    expect(res.degradedSidecars).toEqual([])
    expect(res.sidecars.macroFatigue?.analyzedChapterCount).toBe(4)
    expect(res.sidecars.cooldownBlacklist).toHaveLength(1)
    expect(res.sidecars.upcomingCalendar?.overdueCount).toBe(1)
    expect(res.sidecars.callbackSuggestions?.suggestions).toHaveLength(1)

    const digest = formatPrepareWriteSidecarsPrompt(res)
    expect(digest).toContain("## 写前只读雷达摘要")
    expect(digest).toContain("青铜钥匙来历")
    expect(digest).toContain("沈砚")
    expect(digest).toContain("北境风云")
  })

  it("单个雷达抛错时仅记录 degradedSidecars 与 warnings，绝不阻断其余雷达聚合", async () => {
    const deps: PrepareWriteSidecarDeps = {
      ...makeEmptyDeps(),
      scanMacroFatigue: vi.fn(async () => {
        throw new Error("corrupt fatigue index")
      }),
      loadForeshadowingCalendar: vi.fn(async () => ({
        currentChapter: 6,
        aheadChapters: 5,
        overdue: [],
        dueSoon: [
          {
            id: "fs-2",
            name: "玉佩暗纹",
            description: "玉佩背面的家族刻纹将在第7章揭晓",
            status: "advanced" as const,
            plantedChapter: 1,
            dueStart: 6,
            dueEnd: 7,
            debtLevel: "warning" as const,
            bucket: "dueSoon" as const,
          },
        ],
        dormantLongHorizon: [],
        unscheduled: [],
        activeTotal: 1,
        overdueCount: 0,
        dueSoonCount: 1,
        dormantLongHorizonCount: 0,
        unscheduledCount: 0,
      })),
    }

    const res = await runPrepareWriteSidecars("/proj", 6, deps)
    expect(res.degradedSidecars).toEqual(["macroFatigue"])
    expect(res.warnings[0]).toContain("corrupt fatigue index")
    expect(res.sidecars.upcomingCalendar?.dueSoonCount).toBe(1)
    expect(formatPrepareWriteSidecarsPrompt(res)).toContain("玉佩暗纹")
  })
})
