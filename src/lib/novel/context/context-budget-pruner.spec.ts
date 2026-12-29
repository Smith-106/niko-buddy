// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { ContextPack } from "./context-engine-types"
import {
  loadContextBudgetConfig,
  parseContextBudgetOverrideParams,
  pruneContextPackByBudget,
} from "./context-budget-pruner"

function makeSamplePack(overrides: Partial<ContextPack> = {}): ContextPack {
  return {
    task: "准备写作第76章",
    chapterGoal: "林渊在北境寒潭正面击溃追兵，揭示副符裂痕代价。",
    outline: "场景一：寒潭伏击；场景二：律尺共鸣；场景三：裴玄度赶到。",
    recentSummaries: ["第75章：林渊重伤退入寒潭。"],
    previousChapterEnding: "寒潭冰面咔嚓作响，林渊握紧白玉律尺。",
    characterStates: [
      "- 林渊：重伤未愈，位于北境寒潭",
      "- 裴玄度：正赶往寒潭接应",
      "- 远方路人甲（已退场）：早年在南境经商",
    ].join("\n"),
    soulDoc: "冷峻克制的修仙权谋基调，重因果代价。",
    characterAuras: "林渊：短句克制，不废话。",
    cognitionStates: "林渊尚不知裴玄度已暗中调动北境守军。",
    foreshadowingStates: [
      "- [推进中] 白玉律尺暗裂：林渊心口副符共鸣加剧",
      "- [已回收] 第一卷旧玉佩：已完结",
    ].join("\n"),
    timeline: "深冬初雪第三日夜。",
    relatedSettings: "北境寒潭地理志与灵脉背景介绍。".repeat(30),
    canonRules: "规则一：永久道行池不可逆扣；规则二：三号孔禁装五号印。",
    writingStyle: "古典白话结合现代快节奏悬疑。".repeat(25),
    searchResults: "历史检索参考片段。".repeat(40),
    graphSearchResults: "图谱关系参考片段。".repeat(35),
    mustDo: "必须兑现律尺裂痕的物理反噬。",
    mustAvoid: "禁止让已故角色顾寒活态出场。",
    nextChapterAdvice: "收尾留给第三卷开篇钩子。",
    revisionDirectives: "",
    worldBlueprint: "宏观世界观九洲势力分布与千年断代史。".repeat(40),
    activeEntities: [
      { entityId: "char-linyuan", name: "林渊", type: "character" },
      { entityId: "char-pei", name: "裴玄度", type: "character" },
    ],
    ...overrides,
  }
}

describe("Issue #156.2: context-budget-pruner", () => {
  it("keeps L0 intact, prioritizes L1 over L2, and produces a complete token ledger", () => {
    const pack = makeSamplePack()
    // 设置一个刚好容纳 L0 + 部分 L1、需要裁掉 L2 的预算
    const fullCheck = pruneContextPackByBudget(pack, { budgetTokens: 100_000 })
    const tightBudget = fullCheck.report.l0Tokens + Math.floor(fullCheck.report.l1Tokens * 0.6)

    const res = pruneContextPackByBudget(pack, {
      budgetTokens: tightBudget,
      povCharacter: "林渊",
    })

    expect(res.report.l0Overflow).toBe(false)
    expect(res.report.usedTokens).toBeLessThanOrEqual(tightBudget)
    expect(res.report.l0Tokens).toBe(fullCheck.report.l0Tokens)
    expect(res.report.l2Tokens).toBe(0)

    const includedKeys = new Set(res.report.includedSlices.map((s) => s.key))
    expect(includedKeys.has("chapterGoal")).toBe(true)
    expect(includedKeys.has("canonRules")).toBe(true)
    expect(includedKeys.has("mustAvoid")).toBe(true)
    expect(includedKeys.has("previousChapterEnding")).toBe(true)

    // L2 应以 low_priority 优先让位（绝不在 L1 被裁时插队）
    const worldExcluded = res.report.excludedSlices.find((s) => s.key === "worldBlueprint")
    expect(worldExcluded?.exclusionReason).toBe("low_priority")
    expect(res.pack.worldBlueprint).toBe("")
  })

  it("never silently prunes L0 even when L0 alone exceeds total budget, flagging l0Overflow", () => {
    const pack = makeSamplePack({
      canonRules: "不可协商硬约束条款。".repeat(80),
    })
    const res = pruneContextPackByBudget(pack, { budgetTokens: 100 })
    expect(res.report.l0Overflow).toBe(true)
    expect(res.report.l0OverflowTokens).toBeGreaterThan(0)
    expect(res.report.warnings.some((w) => w.includes("L0"))).toBe(true)
    expect(res.report.l1Tokens).toBe(0)
    expect(res.report.l2Tokens).toBe(0)
    expect(res.report.includedSlices.every((s) => s.effectiveTier === "L0")).toBe(true)
    expect(res.pack.canonRules).toBe(pack.canonRules)
  })

  it("supports explicit pin/mute overrides, pin-over-mute precedence, and duplicate detection", () => {
    const pack = makeSamplePack({
      writingStyle: "完全相同的重复段落内容用于测试去重逻辑。",
      voiceStyleGuide: "完全相同的重复段落内容用于测试去重逻辑。",
    })
    const res = pruneContextPackByBudget(pack, {
      budgetTokens: 20_000,
      pinnedKeys: ["worldBlueprint", "soulDoc"],
      mutedKeys: ["searchResults", "soulDoc"],
    })

    const worldIncluded = res.report.includedSlices.find((s) => s.key === "worldBlueprint")
    expect(worldIncluded?.effectiveTier).toBe("L0")
    expect(worldIncluded?.pinned).toBe(true)

    const soulIncluded = res.report.includedSlices.find((s) => s.key === "soulDoc")
    expect(soulIncluded?.effectiveTier).toBe("L0")
    expect(res.report.warnings.some((w) => w.includes("soulDoc"))).toBe(true)

    const mutedSearch = res.report.excludedSlices.find((s) => s.key === "searchResults")
    expect(mutedSearch?.exclusionReason).toBe("muted")
    expect(res.report.mutedCount).toBe(1)
    expect(res.pack.searchResults).toBe("")

    const dupVoice = res.report.excludedSlices.find((s) => s.key === "voiceStyleGuide")
    expect(dupVoice?.exclusionReason).toBe("duplicate")
  })

  it("folds retired/irrelevant derived-store lines into L2 so they shed before active L1 lines", () => {
    const pack = makeSamplePack()
    const baseline = pruneContextPackByBudget(pack, { budgetTokens: 100_000, povCharacter: "林渊" })
    expect(baseline.report.includedSlices.some((s) => s.key === "characterStates:folded_l2")).toBe(true)

    // 紧缩预算到仅够 L0 + 全部 L1，不放 L2
    const l0PlusL1 = baseline.report.l0Tokens + baseline.report.l1Tokens
    const pruned = pruneContextPackByBudget(pack, { budgetTokens: l0PlusL1, povCharacter: "林渊" })
    expect(pruned.report.excludedSlices.some((s) => s.key === "characterStates:folded_l2")).toBe(true)
    expect(pruned.pack.characterStates).toContain("林渊")
    expect(pruned.pack.characterStates).not.toContain("远方路人甲")
  })

  it("loads .novel/context-budget-config.json safely with ENOENT-only silent fallback", async () => {
    const okReader = vi.fn(async () =>
      JSON.stringify({
        budgetTokens: 12000,
        pinnedKeys: ["worldBlueprint"],
        mutedKeys: ["graphSearchResults"],
      }),
    )
    const loaded = await loadContextBudgetConfig("/book", okReader)
    expect(loaded).toEqual({
      budgetTokens: 12000,
      pinnedKeys: ["worldBlueprint"],
      mutedKeys: ["graphSearchResults"],
    })

    const enoentReader = vi.fn(async () => {
      const err = new Error("ENOENT") as NodeJS.ErrnoException
      err.code = "ENOENT"
      throw err
    })
    expect(await loadContextBudgetConfig("/book", enoentReader)).toBeNull()

    const corruptReader = vi.fn(async () => "{not-json")
    await expect(loadContextBudgetConfig("/book", corruptReader)).rejects.toThrow(/JSON 损坏/)

    const permReader = vi.fn(async () => {
      const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException
      err.code = "EACCES"
      throw err
    })
    await expect(loadContextBudgetConfig("/book", permReader)).rejects.toThrow(/无法读取/)
  })

  it("validates and strips budget override params cleanly", () => {
    const { overrides, restParams } = parseContextBudgetOverrideParams({
      targetChapter: 76,
      budgetTokens: 8000,
      pinnedKeys: ["worldBlueprint", "worldBlueprint"],
      mutedKeys: ["searchResults"],
    })
    expect(overrides).toEqual({
      budgetTokens: 8000,
      pinnedKeys: ["worldBlueprint"],
      mutedKeys: ["searchResults"],
    })
    expect(restParams).toEqual({ targetChapter: 76 })

    expect(() => parseContextBudgetOverrideParams({ budgetTokens: 50 })).toThrow(/budgetTokens/)
    expect(() => parseContextBudgetOverrideParams({ pinnedKeys: "bad" })).toThrow(/pinnedKeys/)
    expect(() => parseContextBudgetOverrideParams({ mutedKeys: [""] })).toThrow(/mutedKeys/)
  })

  it("treats non-positive or non-finite defaultBudgetTokens as unset instead of clamping to MIN_BUDGET_TOKENS (Issue #191.1)", () => {
    const pack = makeSamplePack()
    for (const badDefault of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = pruneContextPackByBudget(pack, {
        defaultBudgetTokens: badDefault,
        povCharacter: "林渊",
      })
      expect(res.report.totalBudgetTokens).toBe(16_000)
      expect(res.report.l0Overflow).toBe(false)
      expect(res.report.excludedSlices).toEqual([])
      expect(res.pack.worldBlueprint).toBe(pack.worldBlueprint)
    }

    // 显式正预算覆盖仍正常生效
    const smallOverride = pruneContextPackByBudget(pack, {
      budgetTokens: 150,
      defaultBudgetTokens: 0,
      povCharacter: "林渊",
    })
    expect(smallOverride.report.totalBudgetTokens).toBe(150)
  })

  it("clears derived fields with only :folded_l2 slices when excluded and preserves folded-only content cleanly (Issue #191.1)", () => {
    const retiredOnlyPack = makeSamplePack({
      foreshadowingStates: "- [已回收] 第一卷旧玉佩：已完结\n- [已废弃] 支线旧线索：已退场",
    })
    const baseline = pruneContextPackByBudget(retiredOnlyPack, {
      budgetTokens: 100_000,
      povCharacter: "林渊",
    })
    expect(baseline.report.includedSlices.some((s) => s.key === "foreshadowingStates")).toBe(false)
    expect(baseline.report.includedSlices.some((s) => s.key === "foreshadowingStates:folded_l2")).toBe(true)

    // 裁掉 L2 后，仅含 :folded_l2 的字段必须被清空，绝不泄漏原文
    const l0Only = baseline.report.l0Tokens
    const pruned = pruneContextPackByBudget(retiredOnlyPack, {
      budgetTokens: l0Only,
      povCharacter: "林渊",
    })
    expect(pruned.report.excludedSlices.some((s) => s.key === "foreshadowingStates:folded_l2")).toBe(true)
    expect(pruned.pack.foreshadowingStates).toBe("")

    // 混合 active + folded_l2：若 active 被静音而 folded_l2 被保留，则仅保留折叠摘要，不泄漏已静音活跃行
    const mixedPack = makeSamplePack()
    const mutedActive = pruneContextPackByBudget(mixedPack, {
      budgetTokens: 100_000,
      povCharacter: "林渊",
      mutedKeys: ["characterStates"],
    })
    expect(mutedActive.report.excludedSlices.some((s) => s.key === "characterStates")).toBe(true)
    expect(mutedActive.report.includedSlices.some((s) => s.key === "characterStates:folded_l2")).toBe(true)
    expect(mutedActive.pack.characterStates).toContain("[L2 折叠摘要")
    expect(mutedActive.pack.characterStates).not.toContain("林渊：重伤未愈")
  })
})
