// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  formatSimulationCardPromptSection,
  resolvePreChapterSimulationCard,
  type PreChapterSimulationCard,
} from "./pre-chapter-simulation-card"

describe("pre-chapter-simulation-card", () => {
  it("resolvePreChapterSimulationCard 安全降级返回 null（story-simulation 已退场）", async () => {
    expect(await resolvePreChapterSimulationCard("/proj", 5)).toBeNull()
    expect(await resolvePreChapterSimulationCard("", undefined)).toBeNull()
  })

  it("formatSimulationCardPromptSection 去重、过滤占位并格式化紧凑提示段", () => {
    const card: PreChapterSimulationCard = {
      frameworkId: "fw-ch5",
      frameworkTitle: "第5章 破局推演",
      chapterNumber: 5,
      matchedNodeTitle: "第5章 档案室对峙",
      minefields: ["主角不可提前认出内奸", "  主角不可提前认出内奸  ", "无", "禁用机械降神"],
      rhythmHints: ["开篇 300 字内抛出警报", "中段保留静默潜行张力"],
      riskSignals: ["核心冲突：线索真伪难辨"],
      recommendationSummary: "优先采取潜行试探分支",
    }
    const formatted = formatSimulationCardPromptSection(card)
    expect(formatted).toContain("来源框架：第5章 破局推演（节点：第5章 档案室对峙）")
    expect(formatted).toContain("【避雷】主角不可提前认出内奸；【避雷】禁用机械降神")
    expect(formatted).toContain("节奏提示：开篇 300 字内抛出警报；中段保留静默潜行张力")
    expect(formatted).toContain("推演风险信号：核心冲突：线索真伪难辨")
    expect(formatted).toContain("推演建议：优先采取潜行试探分支")

    expect(formatSimulationCardPromptSection(null)).toBe("")
    expect(
      formatSimulationCardPromptSection({
        frameworkId: "empty",
        frameworkTitle: "空卡",
        minefields: ["暂无", "   "],
        rhythmHints: ["none"],
        riskSignals: ["..."],
        recommendationSummary: "N/A",
      }),
    ).toBe("")
  })
})
