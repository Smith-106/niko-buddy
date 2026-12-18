import { describe, expect, it } from "vitest"
import { estimateTokens } from "@/lib/token-estimator"
import {
  buildHotFixRepairDirective,
  compactStoreSummaryZeroLlm,
  estimateCjkTokens,
  estimateCjkTokensBreakdown,
  triageInterventionScope,
} from "./arbiter-triage"

describe("arbiter-triage（MOD-09 分诊 / 零LLM压缩 / CJK token 估算）", () => {
  it("estimateCjkTokens 精确区分汉字、中文标点、ASCII 与空白", () => {
    expect(estimateCjkTokens("")).toBe(0)
    const breakdown = estimateCjkTokensBreakdown("林渊拔剑，看向门外。")
    expect(breakdown.cjkIdeographs).toBe(8)
    expect(breakdown.cjkPunctuation).toBe(2)
    expect(breakdown.estimatedTokens).toBe(estimateCjkTokens("林渊拔剑，看向门外。"))
    expect(estimateCjkTokens("林渊拔剑，看向门外。")).toBe(estimateTokens("林渊拔剑，看向门外。"))
    expect(estimateCjkTokens("Hello world!")).toBe(estimateTokens("Hello world!"))
  })

  it("compactStoreSummaryZeroLlm 零 LLM 在预算内保留最新高保真并压缩早期历史", () => {
    const entries = Array.from({ length: 8 }, (_, idx) => ({
      chapterNumber: idx + 1,
      happened: `第${idx + 1}章主角深入古墓探查石碑刻文并遭遇机关阻截，最终从暗道撤出带走玉简线索。`,
      stateChanges: [`林渊：体力下降(${idx + 1})`],
      keyReveals: [`线索${idx + 1}`],
      endingHook: `钩子${idx + 1}`,
    }))
    const compacted = compactStoreSummaryZeroLlm(entries, { maxTokens: 160, preserveLatestCount: 2 })
    expect(compacted.zeroLlm).toBe(true)
    expect(compacted.compactedTokens).toBeLessThanOrEqual(160)
    expect(compacted.compactedText).toContain("[第8章]")
    expect(compacted.droppedCount).toBeGreaterThan(0)

    const strCompact = compactStoreSummaryZeroLlm(
      "第一行历史摘要较长内容，记录旧事件与角色状态变更。\n第二行历史摘要较长内容，记录中段伏笔与冲突推进。\n第三行最新摘要。",
      { maxTokens: 40 },
    )
    expect(strCompact.zeroLlm).toBe(true)
    expect(strCompact.compactedTokens).toBeLessThanOrEqual(40)
    expect(strCompact.droppedCount).toBeGreaterThan(0)
  })

  it("triageInterventionScope 严格区分 hot_fix（局部瑕疵）vs revise（结构崩坏）", () => {
    expect(triageInterventionScope({ issues: [] }).scope).toBe("none")

    const localOnly = triageInterventionScope({
      issues: [
        { severity: "warning", type: "anti_ai", evidence: "第3段", message: "“不由自主地”出现频次偏高", suggestion: "替换为具体肢体反应" },
      ],
      totalParagraphs: 12,
    })
    expect(localOnly.scope).toBe("hot_fix")
    expect(localOnly.directive).toContain("局部热修指令 (hot_fix)")
    expect(buildHotFixRepairDirective(localOnly, [{ message: "局部修词" }])).toContain("严禁重写整章")

    const structural = triageInterventionScope({
      issues: [
        { severity: "error", type: "consistency", evidence: "第5段", message: "主角凭空得知密道机关密码" },
      ],
      totalParagraphs: 12,
    })
    expect(structural.scope).toBe("revise")
    expect(structural.directive).toBe("")

    const multiErrors = triageInterventionScope({
      issues: [
        { severity: "error", type: "style", message: "瑕疵1" },
        { severity: "error", type: "style", message: "瑕疵2" },
        { severity: "error", type: "style", message: "瑕疵3" },
        { severity: "error", type: "style", message: "瑕疵4" },
      ],
    })
    expect(multiErrors.scope).toBe("revise")

    expect(compactStoreSummaryZeroLlm("", { maxTokens: 80 }).compactedText).toBe("")
    expect(compactStoreSummaryZeroLlm([], { maxTokens: 80 }).compactedText).toBe("")
    const tinyBudget = compactStoreSummaryZeroLlm(
      [
        { chapter: 1, summary: "甲".repeat(80), stateChanges: [{ entity: "甲", change: "升阶" }] },
        { chapter: 2, happened: "乙".repeat(80), stateChanges: [{ entity: "乙", change: "受伤" }], keyReveals: ["密匙"], endingHook: "夜半钟鸣" },
        { chapter: 3, happened: "丙".repeat(80) },
      ],
      { maxEntries: 2, maxTokens: 40, preserveLatestCount: 1 },
    )
    expect(tinyBudget.compactedTokens).toBeLessThanOrEqual(40)
    expect(tinyBudget.zeroLlm).toBe(true)

    expect(triageInterventionScope({ issues: [], userRequest: "需要整章重写结构" }).scope).toBe("revise")
    const reqHotFix = triageInterventionScope({ issues: [], userRequest: "润色第2段对白语气" })
    expect(reqHotFix.scope).toBe("hot_fix")
    expect(reqHotFix.directive).toContain("局部指令")
    expect(
      triageInterventionScope({
        issues: [{ severity: "warning", message: "轻微措辞重复" }],
        totalParagraphs: 4,
        affectedParagraphIndices: [0, 1, 2],
      }).scope,
    ).toBe("revise")
    expect(buildHotFixRepairDirective(structural, [])).toBe("")
  })

  it("S1-A: timeline/foreshadowing/setting/consistency_mechanical/contract/state_delta_light_check 级 error 分诊为 revise", () => {
    const structuralLegacyAndMechanicalTypes = [
      "timeline",
      "foreshadowing",
      "setting",
      "consistency_mechanical",
      "contract",
      "state_delta_light_check",
    ] as const

    for (const type of structuralLegacyAndMechanicalTypes) {
      const errorTriage = triageInterventionScope({
        issues: [{ severity: "error", type, evidence: "第2段", message: "数值锚点存在冲突" }],
        totalParagraphs: 10,
      })
      expect(errorTriage.scope, `error ${type} 必须走 revise`).toBe("revise")
      expect(errorTriage.directive).toBe("")

      const warnTriage = triageInterventionScope({
        issues: [{ severity: "warning", type, evidence: "第2段", message: "轻微提示待核对" }],
        totalParagraphs: 10,
      })
      expect(warnTriage.scope, `warning ${type} 无结构关键词时仍走 hot_fix`).toBe("hot_fix")
    }
  })
})
