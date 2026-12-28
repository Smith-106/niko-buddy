// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "../chapter/chapter-ingest-types"
import type { ContextPack } from "./context-engine-types"

const readFileMock = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>())
const simMock = vi.hoisted(() => ({
  resolvePreChapterSimulationCard: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: readFileMock }
})

vi.mock("./pre-chapter-simulation-card", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pre-chapter-simulation-card")>()
  return {
    ...actual,
    resolvePreChapterSimulationCard: simMock.resolvePreChapterSimulationCard,
  }
})

import {
  applyWaveCEnrichmentToPack,
  loadBookRulesPromptFragment,
  loadTimelinePromptFragment,
  loadWaveCContextEnrichment,
} from "./context-engine-sections"
import { contextPackToPrompt } from "./context-engine-prompt"

describe("context-engine-sections: timeline & book-rules datasource_error gap reporting (D2.4)", () => {
  beforeEach(() => {
    readFileMock.mockReset()
  })

  it("loadTimelinePromptFragment 在 JSON 损坏、schema 非法或非 ENOENT I/O 错误时上报 datasource_error，ENOENT 静默", async () => {
    const gaps: Array<[string, string]> = []
    const recordGap = (section: string, reason: string) => {
      gaps.push([section, reason])
    }

    // 1) ENOENT → 静默返回 "" 且不记 gap
    readFileMock.mockRejectedValueOnce(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }))
    expect(await loadTimelinePromptFragment("/proj", undefined, 5, recordGap)).toBe("")
    expect(gaps).toEqual([])

    // 2) schema 非法 → 上报 timeline datasource_error
    readFileMock.mockResolvedValueOnce(JSON.stringify({ version: 99, entries: "bad" }))
    expect(await loadTimelinePromptFragment("/proj", undefined, 5, recordGap)).toBe("")
    expect(gaps).toEqual([["timeline", "datasource_error"]])

    // 3) JSON 损坏 → 上报 timeline datasource_error
    readFileMock.mockResolvedValueOnce("{corrupt-timeline")
    expect(await loadTimelinePromptFragment("/proj", undefined, 5, recordGap)).toBe("")
    expect(gaps).toEqual([
      ["timeline", "datasource_error"],
      ["timeline", "datasource_error"],
    ])
  })

  it("loadBookRulesPromptFragment 在 JSON 损坏或非 ENOENT I/O 错误时上报 datasource_error，ENOENT 静默", async () => {
    const gaps: Array<[string, string]> = []
    const recordGap = (section: string, reason: string) => {
      gaps.push([section, reason])
    }

    // 1) ENOENT → 静默
    readFileMock.mockRejectedValueOnce(Object.assign(new Error("ENOENT: missing"), { code: "ENOENT" }))
    expect(await loadBookRulesPromptFragment("/proj", undefined, recordGap)).toBe("")
    expect(gaps).toEqual([])

    // 2) JSON 损坏 → 上报 bookRules datasource_error
    readFileMock.mockResolvedValueOnce("{corrupt-book-rules")
    expect(await loadBookRulesPromptFragment("/proj", undefined, recordGap)).toBe("")
    expect(gaps).toEqual([["bookRules", "datasource_error"]])

    // 3) schema 非法（合法 JSON 但非 book-rules 对象）→ 上报 bookRules datasource_error
    readFileMock.mockResolvedValueOnce("\uFEFF[]")
    expect(await loadBookRulesPromptFragment("/proj", undefined, recordGap)).toBe("")
    expect(gaps).toEqual([
      ["bookRules", "datasource_error"],
      ["bookRules", "datasource_error"],
    ])

    // 4) EIO 读盘错误 → 上报 bookRules datasource_error
    readFileMock.mockRejectedValueOnce(Object.assign(new Error("EIO: disk failure"), { code: "EIO" }))
    expect(await loadBookRulesPromptFragment("/proj", undefined, recordGap)).toBe("")
    expect(gaps).toEqual([
      ["bookRules", "datasource_error"],
      ["bookRules", "datasource_error"],
      ["bookRules", "datasource_error"],
    ])
  })
})

function makeEmptyContextPack(): ContextPack {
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

describe("context-engine-sections: Wave C 推演卡与近章原型指纹（自 context-engine-wave-c 折叠并入）", () => {
  beforeEach(() => {
    simMock.resolvePreChapterSimulationCard.mockReset()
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

    const pack = makeEmptyContextPack()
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

    const pack = makeEmptyContextPack()
    applyWaveCEnrichmentToPack(pack, undefined)
    applyWaveCEnrichmentToPack(pack, waveC)
    expect(pack.simulationCard).toBeUndefined()
    expect(pack.simulationCardData).toBeUndefined()
    expect(pack.archetypeFingerprints).toBeUndefined()
    expect(pack.archetypeFingerprintsData).toBeUndefined()
  })
})
