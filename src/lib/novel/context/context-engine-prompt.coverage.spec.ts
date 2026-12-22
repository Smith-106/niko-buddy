import { afterEach, describe, expect, it, vi } from "vitest"
import i18n from "@/i18n"
import type { ContextPack } from "./context-engine"
import {
  canonRulesDelta,
  contextPackToPrompt,
  renderCanonRulesBaseForStablePrefix,
  splitCanonRules,
} from "./context-engine-prompt"

function makePack(overrides: Partial<ContextPack> = {}): ContextPack {
  return {
    task: "写第10章",
    ...overrides,
  } as ContextPack
}

describe("context-engine-prompt extra branch coverage", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("uses fallbackTitle when i18n.exists returns false and serializes styleExemplars/activeEntities/hardInject/formerFacts", () => {
    vi.spyOn(i18n, "exists").mockReturnValue(false)
    const pack = makePack({
      styleExemplars: [
        { text: "短句如刀。", markType: "pacing", note: "快节奏" },
        { text: "无备注句子。", markType: "unknown_mark" as never },
        { text: "缺类型句子。", markType: undefined as never },
        { text: "   ", markType: "style" },
      ] as unknown as ContextPack["styleExemplars"],
      voiceStyleGuide: "冷静克制，多动作少抒情。",
      techniqueBlocks: "冲突递增三步法。",
      marketRadar: "当下流行快穿反转。",
      hardInject: [{ text: "主角左手骨折未愈" }] as unknown as ContextPack["hardInject"],
      activeEntities: [
        { entityId: "e1", type: "character", name: "林凡", tags: ["主角", "剑修"] },
        { entityId: "e2", type: "character", name: "苏婉", tags: [] },
      ],
      temporalFacts: [
        { id: "t1", subject: "林凡", predicate: "持有", object: "玄铁剑", validFrom: 8, validUntil: 999 },
        { id: "t2", subject: "苏婉", predicate: "", object: "失踪", validFrom: 9, validUntil: 999 },
      ] as unknown as ContextPack["temporalFacts"],
      formerFacts: [
        { id: "f1", subject: "林凡", predicate: "持有", object: "木剑", validFrom: 1, validUntil: 7 },
        { id: "f2", subject: "苏婉", predicate: "", object: "在城中", validFrom: 1, validUntil: 8 },
        { id: "f3", subject: "陈长老", predicate: "阵营", object: "正道", validFrom: 1, validUntil: 6 },
      ] as unknown as ContextPack["formerFacts"],
    })

    const prompt = contextPackToPrompt(pack, undefined, {
      layeredRecall: "full",
      temporalFactsEnabled: true,
      hardInjectEnabled: true,
    })

    expect(prompt).toContain("## 风格示范锚点（正向参考）")
    expect(prompt).toContain("## 声音与风格指南")
    expect(prompt).toContain("## 写作技法规则")
    expect(prompt).toContain("## 市场热点参考")
    expect(prompt).toContain("- [节奏] 短句如刀。（注：快节奏）")
    expect(prompt).toContain("- [unknown_mark] 无备注句子。")
    expect(prompt).toContain("- [文风] 缺类型句子。")
    expect(prompt).toContain("- 主角左手骨折未愈")
    expect(prompt).toContain("- 林凡 (tags: 主角, 剑修)")
    expect(prompt).toContain("- 苏婉")
    expect(prompt).toContain("曾以为「林凡持有 木剑」→ 现「林凡持有 玄铁剑」")
    expect(prompt).toContain("曾以为「苏婉在城中」→ 现「苏婉失踪」")
    expect(prompt).toContain("当前已失效，禁止作为当前叙述事实")
  })

  it("covers canonRules layeredRecall modes, array canonRules, excludeOutline, and splitCanonRules exact match", () => {
    const exactPack = makePack({ canonRules: "铁律A", canonRulesBase: "铁律A" })
    expect(splitCanonRules(exactPack)).toEqual({ stable: "铁律A", delta: "" })
    expect(canonRulesDelta("铁律A\n增量B", "铁律A")).toBe("增量B")
    expect(renderCanonRulesBaseForStablePrefix(exactPack)).toContain("铁律A")

    const arrayCanonPack = makePack({
      outline: "本章大纲内容",
      canonRules: ["规则一", "规则二"] as unknown as string,
    })
    const skipped = contextPackToPrompt(arrayCanonPack, undefined, {
      layeredRecall: "scenario_persona",
      temporalFactsEnabled: false,
      excludeOutline: true,
    })
    expect(skipped).not.toContain("本章大纲内容")
    expect(skipped).not.toContain("规则一")

    const included = contextPackToPrompt(arrayCanonPack, undefined, {
      layeredRecall: "scenario_persona",
      temporalFactsEnabled: true,
    })
    expect(included).toContain("规则一")
  })

  it("records section truncation gaps for both string and array sections without duplicating existing gaps", () => {
    const pack = makePack({
      outline: "甲乙丙丁".repeat(40),
      hardInject: [{ text: "硬注入规则".repeat(30) }] as unknown as ContextPack["hardInject"],
      gaps: [
        { type: "truncated", ref: "section:outline", reason: "budget_exceeded", originalLength: 100, retainedLength: 20 },
      ],
    })

    contextPackToPrompt(pack, undefined, {
      hardInjectEnabled: true,
      sectionCharBudget: 24,
    })

    const outlineGaps = pack.gaps?.filter((g) => g.ref === "section:outline") ?? []
    const hardInjectGaps = pack.gaps?.filter((g) => g.ref === "section:hardInject") ?? []
    expect(outlineGaps.length).toBe(1)
    expect(hardInjectGaps.length).toBe(1)
  })

  it("handles budget trimming when only non-protected sections exist, when sections are arrays, and when keptSections is empty", () => {
    const nonProtectedOnly = makePack({
      relatedSettings: Array.from({ length: 12 }, (_, i) => `背景设定条目${i}：${"详细设定内容".repeat(20)}`).join("\n"),
      searchResults: Array.from({ length: 8 }, (_, i) => `检索片段${i}：${"无关细节".repeat(25)}`).join("\n"),
    })
    const trimmedNonProtected = contextPackToPrompt(nonProtectedOnly, 60)
    expect(trimmedNonProtected.length).toBeGreaterThan(0)

    const emptySectionsLongTask = makePack({
      task: "超长任务目标说明文本".repeat(40),
    })
    const tinyBudget = contextPackToPrompt(emptySectionsLongTask, 8)
    expect(tinyBudget.length).toBeGreaterThan(0)

    const arrayProtectedPack = makePack({
      canonRules: "固定铁律：主角不可使用禁术。\n动态铁律：第10章夜间封城。",
      canonRulesBase: "固定铁律：主角不可使用禁术。",
      hardInject: Array.from({ length: 5 }, (_, i) => ({ text: `高优硬注入${i}：${"关键约束".repeat(18)}` })) as unknown as ContextPack["hardInject"],
      characterStates: "林凡：重伤状态".repeat(20),
    })
    const compactHit = contextPackToPrompt(arrayProtectedPack, 120, {
      hardInjectEnabled: true,
      excludeCanonRulesBase: true,
    })
    expect(compactHit).toContain("第10章夜间封城")

    const nonP0ProtectedOnly = makePack({
      characterStates: "角色状态超长内容".repeat(40),
    })
    const tightCharStates = contextPackToPrompt(nonP0ProtectedOnly, 45)
    expect(tightCharStates.length).toBeGreaterThan(0)

    // L587-588: compactPrompt fits within tokenBudget after P0 fallback compaction
    const p0CompactFit = makePack({
      canonRules: "固定铁律：".repeat(30),
    })
    const compactFitRes = contextPackToPrompt(p0CompactFit, 52)
    expect(compactFitRes.length).toBeGreaterThan(0)

    // L658 & L677-678 & L681: exercise appendRestorePackWithinBudget via trimResult.restorePack (whitespace, binary search shrink, lo <= 0)
    const restorePackHeavy = makePack({
      task: "写第11章",
      canonRules: "铁律：不可违背主角设定。".repeat(8),
      characterStates: "林凡：冷静沉着，持剑待敌。".repeat(25),
      relatedSettings: Array.from({ length: 14 }, (_, i) => `背景${i}：${"详细设定内容".repeat(18)}`).join("\n"),
      recentChapterContents: [
        { chapter: 9, title: "前章", content: "第9章正文内容。".repeat(60) },
      ] as unknown as ContextPack["recentChapterContents"],
    })
    const withRestoreShrink = contextPackToPrompt(restorePackHeavy, 240)
    expect(withRestoreShrink.length).toBeGreaterThan(0)

    // 阶梯预算扫描：命中 compactPrompt 直接达标、remainingTokens < 12 跳过压缩恢复包以及二分截断分支
    for (const budget of [24, 48, 72, 96, 128, 160, 192, 220, 280, 360]) {
      expect(contextPackToPrompt(p0CompactFit, budget).length).toBeGreaterThan(0)
      expect(contextPackToPrompt(restorePackHeavy, budget).length).toBeGreaterThan(0)
    }
  })
})
