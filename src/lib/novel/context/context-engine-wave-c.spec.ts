// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "../chapter/chapter-ingest-types"
import type { ContextPack } from "./context-engine-types"

const simMock = vi.hoisted(() => ({
  resolvePreChapterSimulationCard: vi.fn(),
}))

vi.mock("./pre-chapter-simulation-card", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pre-chapter-simulation-card")>()
  return {
    ...actual,
    resolvePreChapterSimulationCard: simMock.resolvePreChapterSimulationCard,
  }
})

import {
  applyWaveCEnrichmentToPack,
  loadWaveCContextEnrichment,
} from "./context-engine-wave-c"
import { contextPackToPrompt } from "./context-engine-prompt"

function makePack(): ContextPack {
  return {
    task: "写第4章",
    chapterGoal: "推进线索",
    outline: "第4章大纲",
    recentSummaries: [],
    previousChapterEnding: "",
    characterStates: "",
    soulDoc: "",
    characterAuras: "",
    cognitionStates: "",
    foreshadowingStates: "",
    timeline: "",
    relatedSettings: "",
    canonRules: "",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
  }
}

describe("context-engine-wave-c", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    simMock.resolvePreChapterSimulationCard.mockResolvedValue(null)
  })

  it("并行装载战前推演卡与近章原型指纹并挂载至 ContextPack 与 prompt", async () => {
    simMock.resolvePreChapterSimulationCard.mockResolvedValueOnce({
      frameworkId: "fw-4",
      frameworkTitle: "第4章推演",
      chapterNumber: 4,
      minefields: ["禁写现代俚语"],
      rhythmHints: ["收尾留钩"],
      riskSignals: [],
    })
    const snapshots = [
      { chapterNumber: 1, summary: "雨夜开场，冷风吹过。", endingHook: "他冷笑问：你怕了吗？" },
      { chapterNumber: 2, summary: "夜色笼罩长街，细雨无声。", endingHook: "她轻声问：账册呢？" },
      { chapterNumber: 4, summary: "“绝不能读取当前章”", endingHook: "" },
    ] as unknown as ChapterSnapshot[]

    const waveC = await loadWaveCContextEnrichment("/proj", 4, async () => snapshots)
    expect(waveC.simulationCard?.frameworkId).toBe("fw-4")
    expect(waveC.archetypeFingerprints?.windowChapters).toEqual([1, 2])

    const pack = makePack()
    applyWaveCEnrichmentToPack(pack, waveC)
    expect(pack.simulationCardData?.minefields).toEqual(["禁写现代俚语"])
    expect(pack.archetypeFingerprintsData?.overusedOpeningArchetypes).toContain("environment_weather")

    const prompt = contextPackToPrompt(pack)
    expect(prompt).toContain("## 战前 X 光排雷卡")
    expect(prompt).toContain("禁写现代俚语")
    expect(prompt).toContain("## 近章原型去重指纹")
    expect(prompt).toContain("防复用提醒：")
  })

  it("空数据与快照抛错时字节级零注入且不抛异常", async () => {
    const waveC = await loadWaveCContextEnrichment("/proj", 3, async () => {
      throw new Error("snapshot io failed")
    })
    expect(waveC.simulationCard).toBeNull()
    expect(waveC.archetypeFingerprints).toBeNull()

    const pack = makePack()
    applyWaveCEnrichmentToPack(pack, undefined)
    applyWaveCEnrichmentToPack(pack, waveC)
    expect(pack.simulationCard).toBeUndefined()
    expect(pack.simulationCardData).toBeUndefined()
    expect(pack.archetypeFingerprints).toBeUndefined()
    expect(pack.archetypeFingerprintsData).toBeUndefined()
  })
})
