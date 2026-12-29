import { describe, expect, it } from "vitest"
import {
  runDeAiSelfCheck,
  selfCheckToText,
  SELFCHECK_PASS_THRESHOLD,
  SELFCHECK_WEIGHTS,
} from "./de-ai-selfcheck"

const CLEAN_TEXT = "他推开门，夜风卷着雨丝扑在脸上。走廊尽头那盏灯还亮着，像一只不肯闭上的眼睛。他没说话，只是把伞轻轻放在墙边。"

const SLOP_TEXT = "这一切显然都是事实，实际上毫无疑问。与此同时，他感到复杂而微妙。然而，心中五味杂陈，时间一分一秒过去。"

describe("de-ai-selfcheck — 4-pass 自检 (P1-3)", () => {
  it("干净文本 → PASS 且综合分高", () => {
    const r = runDeAiSelfCheck(CLEAN_TEXT, CLEAN_TEXT)
    expect(r.verdict).toBe("PASS")
    expect(r.overall).toBeGreaterThanOrEqual(SELFCHECK_PASS_THRESHOLD)
    expect(r.productHardGate).toBe(false)
  })

  it("slop 文本 → REVIEW", () => {
    const r = runDeAiSelfCheck(SLOP_TEXT, SLOP_TEXT)
    expect(r.overall).toBeLessThan(SELFCHECK_PASS_THRESHOLD)
    expect(r.verdict).toBe("REVIEW")
  })

  it("改写后改善 → fingerprintDelta.improved", () => {
    const r = runDeAiSelfCheck(SLOP_TEXT, CLEAN_TEXT)
    expect(r.fingerprintDelta.improved).toBe(true)
    expect(r.summary).toContain("PASS")
  })

  it("7 维齐全且权重和为 1", () => {
    const r = runDeAiSelfCheck(CLEAN_TEXT, CLEAN_TEXT)
    expect(r.dimensions.length).toBe(7)
    expect(r.dimensions.map((d) => d.dimension)).toEqual([
      "词汇", "句式", "对白", "叙事", "心理", "场景", "节奏",
    ])
    const w = Object.values(SELFCHECK_WEIGHTS).reduce((a, b) => a + b, 0)
    expect(w).toBeCloseTo(1, 5)
  })

  it("selfCheckToText 输出关键信息", () => {
    const r = runDeAiSelfCheck(CLEAN_TEXT, CLEAN_TEXT)
    const t = selfCheckToText(r)
    expect(t).toContain("overall=")
    expect(t).toContain("指纹 delta")
    expect(t).toContain("Track B soft")
  })

  it("对白维识别说话人动词标签多样性，且长章按千字密度归一 (#123.5)", () => {
    const repetitiveDialogue = [
      "他说：「走吧。」",
      "他说：「别回头。」",
      "他说：「雨越下越大了。」",
      "他说：「前面就是渡口。」",
      "他说：「快上船。」",
    ].join("\n")
    const variedDialogue = [
      "他低声道：「走吧。」",
      "林砚反问道：「去哪？」",
      "掌柜笑道：「雨越下越大了。」",
      "船夫喊道：「快上船！」",
      "阿青叹道：「只能先走了。」",
    ].join("\n")
    const rRep = runDeAiSelfCheck(repetitiveDialogue, repetitiveDialogue)
    const rVar = runDeAiSelfCheck(variedDialogue, variedDialogue)
    const dRep = rRep.dimensions.find((d) => d.dimension === "对白")!.score
    const dVar = rVar.dimensions.find((d) => d.dimension === "对白")!.score
    expect(dVar).toBeGreaterThan(dRep)

    // 3000 字长章中偶发 2 次 TIER1 词按千字密度归一不应被裸计数压低
    const longChapter = "他推开院门，檐下雨滴砸在青石板上，石阶缝里冒出一层细沫。".repeat(120) + "显然他早知道。事实上没人拦他。"
    const rLong = runDeAiSelfCheck(longChapter, longChapter)
    const narrativeScore = rLong.dimensions.find((d) => d.dimension === "叙事")!.score
    expect(narrativeScore).toBeGreaterThan(0.8)
  })
})
