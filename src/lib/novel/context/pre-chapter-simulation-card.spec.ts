// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SimulationReport, StoryFramework } from "../story-simulation/types"

const storeMocks = vi.hoisted(() => ({
  loadFrameworks: vi.fn(),
  loadSimulationResults: vi.fn(),
}))

vi.mock("../story-simulation/framework-store", () => ({
  loadFrameworks: storeMocks.loadFrameworks,
  loadSimulationResults: storeMocks.loadSimulationResults,
}))

import {
  formatSimulationCardPromptSection,
  resolvePreChapterSimulationCard,
} from "./pre-chapter-simulation-card"

function makeFramework(overrides: Partial<StoryFramework> = {}): StoryFramework {
  return {
    id: "fw-ch5",
    title: "第5章 破局推演",
    shortTitle: "破局",
    premise: "夜探档案室",
    targetWords: 3200,
    simulationMode: "decision-tree",
    sourceChapters: 4,
    minefields: ["主角不可提前认出内奸", "  主角不可提前认出内奸  ", "禁用机械降神"],
    rhythmHints: ["开篇 300 字内抛出警报", "中段保留静默潜行张力"],
    nodes: [
      {
        index: 5,
        phase: "承",
        title: "第5章 档案室对峙",
        coreConflict: "线索真伪难辨",
        involvedCharacters: ["林砚", "顾舟"],
        goal: "查清封条篡改者",
        causeFromPrev: "第4章尾声发现篡改封条",
        expectedOutcome: "锁定内奸方向",
      },
    ],
    createdAt: "2026-12-26T00:00:00Z",
    ...overrides,
  }
}

describe("pre-chapter-simulation-card", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storeMocks.loadFrameworks.mockResolvedValue([])
    storeMocks.loadSimulationResults.mockResolvedValue([])
  })

  it("提取去重后的雷区、节奏提示、推演风险信号与建议", async () => {
    const report: SimulationReport = {
      frameworkId: "fw-ch5",
      mode: "decision-tree",
      createdAt: "2026-12-26T00:00:00Z",
      branches: [
        {
          title: "强攻",
          summary: "硬闯",
          keyEvents: ["突破暗哨"],
          probability: "low",
          pros: "快",
          cons: "人设崩塌",
          recommendation: false,
        },
      ],
      characterAnalyses: [
        {
          characterId: "c1",
          name: "林砚",
          behaviors: [{ node: "5", action: "硬闯", motivation: "焦躁" }],
          stateChanges: [],
          consistencyScore: 62,
        },
        {
          characterId: "c2",
          name: "顾舟",
          behaviors: [{ node: "5", action: "观察", motivation: "谨慎" }],
          stateChanges: [],
          consistencyScore: 90,
        },
      ],
      recommendation: "优先采取潜行试探分支",
    }
    storeMocks.loadFrameworks.mockResolvedValueOnce([makeFramework()])
    storeMocks.loadSimulationResults.mockResolvedValueOnce([{ report }])
    const card = await resolvePreChapterSimulationCard("/proj", 5)
    expect(card).not.toBeNull()
    expect(card?.minefields).toEqual(["主角不可提前认出内奸", "禁用机械降神"])
    expect(card?.rhythmHints).toEqual(["开篇 300 字内抛出警报", "中段保留静默潜行张力"])
    expect(card?.riskSignals).toContain("核心冲突：线索真伪难辨")
    expect(card?.riskSignals).toContain("前因承接：第4章尾声发现篡改封条")
    expect(card?.riskSignals).toContain("分支风险(强攻)：人设崩塌")
    expect(card?.riskSignals).toContain("角色一致性预警：林砚(62)")
    expect(card?.riskSignals.some((s) => s.includes("顾舟"))).toBe(false)

    const formatted = formatSimulationCardPromptSection(card)
    expect(formatted).toContain("来源框架：第5章 破局推演")
    expect(formatted).toContain("【避雷】主角不可提前认出内奸")
    expect(formatted).toContain("节奏提示：")
    expect(formatted).toContain("推演建议：优先采取潜行试探分支")
  })

  it("空框架返回 null 且格式化为空串，异常优雅降级", async () => {
    storeMocks.loadFrameworks.mockResolvedValueOnce([
      makeFramework({ minefields: [], rhythmHints: [], nodes: [] }),
    ])
    expect(await resolvePreChapterSimulationCard("/proj", 2)).toBeNull()
    expect(formatSimulationCardPromptSection(null)).toBe("")
    expect(await resolvePreChapterSimulationCard("", 5)).toBeNull()

    storeMocks.loadFrameworks.mockResolvedValueOnce([makeFramework()])
    storeMocks.loadSimulationResults.mockRejectedValueOnce(new Error("read failed"))
    const card = await resolvePreChapterSimulationCard("/proj", 5)
    expect(card?.frameworkId).toBe("fw-ch5")

    storeMocks.loadFrameworks.mockRejectedValueOnce(new Error("boom"))
    expect(await resolvePreChapterSimulationCard("/proj", 5)).toBeNull()

    // No targetChapter + framework with > 12 minefields caps output cleanly
    storeMocks.loadFrameworks.mockResolvedValueOnce([
      makeFramework({
        title: "通用框架",
        shortTitle: undefined,
        minefields: Array.from({ length: 15 }, (_, i) => `雷区${i + 1}`),
        rhythmHints: [],
        nodes: [],
      }),
    ])
    storeMocks.loadSimulationResults.mockResolvedValueOnce([])
    const capped = await resolvePreChapterSimulationCard("/proj", undefined)
    expect(capped?.minefields).toHaveLength(12)
    expect(capped?.chapterNumber).toBeUndefined()

    // Match by node index (when node title doesn't mention 第N章) + empty matched card returns null
    storeMocks.loadFrameworks.mockResolvedValueOnce([
      makeFramework({
        title: "索引匹配框架",
        shortTitle: "索引",
        minefields: [],
        rhythmHints: [],
        nodes: [
          {
            index: 7,
            phase: "转",
            title: "转折点",
            coreConflict: "",
            involvedCharacters: [],
            goal: "",
            causeFromPrev: "",
            expectedOutcome: "",
          },
        ],
      }),
    ])
    storeMocks.loadSimulationResults.mockResolvedValueOnce([])
    expect(await resolvePreChapterSimulationCard("/proj", 7)).toBeNull()

    // Fallback match via rhythmHints only when targetChapter < 1; shortTitle match & report with empty cons/high score/empty recommendation
    storeMocks.loadFrameworks.mockResolvedValueOnce([
      makeFramework({
        title: "无章号标题",
        shortTitle: "第 3 章要点",
        minefields: [],
        rhythmHints: ["节奏稳住"],
        nodes: [],
      }),
    ])
    storeMocks.loadSimulationResults.mockResolvedValueOnce([
      {
        report: {
          frameworkId: "fw-ch5",
          mode: "decision-tree",
          createdAt: "2026-12-26T00:00:00Z",
          branches: [
            { title: "稳妥", summary: "s", keyEvents: [], probability: "high", pros: "p", cons: "   ", recommendation: true },
          ],
          characterAnalyses: [
            { characterId: "c1", name: "甲", behaviors: [], stateChanges: [], consistencyScore: 95 },
          ],
          recommendation: "   ",
        },
      },
    ])
    const shortMatch = await resolvePreChapterSimulationCard("/proj", 3)
    expect(shortMatch?.rhythmHints).toEqual(["节奏稳住"])
    expect(shortMatch?.recommendationSummary).toBeUndefined()
    expect(formatSimulationCardPromptSection(shortMatch)).toBe("来源框架：无章号标题\n节奏提示：节奏稳住")

    storeMocks.loadFrameworks.mockResolvedValueOnce([
      makeFramework({ title: "通用", shortTitle: undefined, minefields: [], rhythmHints: ["慢起"], nodes: [] }),
    ])
    storeMocks.loadSimulationResults.mockResolvedValueOnce([])
    expect((await resolvePreChapterSimulationCard("/proj", 0))?.rhythmHints).toEqual(["慢起"])
  })
})
