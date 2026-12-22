/**
 * numeric-fact-checker.branch.spec.ts — 分支覆盖专项（覆盖率战役第九批）。
 * 增补 numeric-fact-checker.spec.ts 未覆盖的可达臂：畸形数值跳过、阿拉伯数字序数、
 * 未知主语双路径、金额/度量标签。另有 7 个分支确证不可达，见交付报告。
 */
import { describe, expect, it } from "vitest"
import { extractNumericFacts, runNumericFactCheck } from "./numeric-fact-checker"

describe("numeric-fact-checker 可达分支补齐", () => {
  it("畸形数值（Number 非有限）跳过：1.2.3 元 → 无事实", () => {
    expect(extractNumericFacts("主角有 1.2.3 元。", 1, ["主角"])).toEqual([])
  })

  it("阿拉伯数字序数：3 层 → kind ordinal（includes 真臂）", () => {
    const facts = extractNumericFacts("主角登上 3 层。", 1, ["主角"])
    expect(facts).toHaveLength(1)
    expect(facts[0]!.kind).toBe("ordinal")
    expect(facts[0]!.subject).toBe("主角")
    expect(facts[0]!.normalizedValue).toBe(3)
  })

  it("未知主语（基数路径）：无主语文本 → 未知", () => {
    const facts = extractNumericFacts("3 个随从。", 1, ["主角"])
    expect(facts).toHaveLength(1)
    expect(facts[0]!.subject).toBe("未知")
    expect(facts[0]!.rawValue).toBe("3")
  })

  it("未知主语（中文数字路径）：无主语境界 → 未知", () => {
    const facts = extractNumericFacts("练气十二层。", 1, ["主角"])
    expect(facts).toHaveLength(1)
    expect(facts[0]!.kind).toBe("ordinal")
    expect(facts[0]!.subject).toBe("未知")
    expect(facts[0]!.rawValue).toBe("十二")
  })

  it("金额标签臂：3 元 vs 5 元 → 金额 candidate_conflict", () => {
    const findings = runNumericFactCheck([
      { chapter: 1, text: "主角有 3 元。" },
      { chapter: 2, text: "主角有 5 元。" },
    ], ["主角"])
    expect(findings).toHaveLength(1)
    expect(findings[0]!.verdict).toBe("candidate_conflict")
    expect(findings[0]!.message).toContain("金额")
    expect(findings[0]!.evidence).toContain("kind=money")
  })

  it("度量标签臂：1 公里 vs 2 公里 → 度量 candidate_conflict", () => {
    const findings = runNumericFactCheck([
      { chapter: 1, text: "他跑了 1 公里。" },
      { chapter: 2, text: "他跑了 2 公里。" },
    ], ["他"])
    expect(findings).toHaveLength(1)
    expect(findings[0]!.verdict).toBe("candidate_conflict")
    expect(findings[0]!.message).toContain("度量")
    expect(findings[0]!.evidence).toContain("kind=measure")
  })

  it("物理/叠词上下文过滤与自定义 powerSystems 无主语跳过及降序分支", () => {
    // 1) 重叠量词 / 物理动词+层 / 建筑名词+层 均不计入境界序数
    expect(extractNumericFacts("主角炼气三层层叠。", 1, ["主角"])).toEqual([])
    expect(extractNumericFacts("主角炼气时裹了三层。", 1, ["主角"])).toEqual([])
    expect(extractNumericFacts("主角在铁壳楼三层炼气。", 1, ["主角"])).toEqual([])

    // 2) 自定义降序体系（如诡秘序列）+ 句内无已知主语跳过 + 同章升序无冲突
    const findings = runNumericFactCheck(
      [
        { chapter: 1, text: "路人提及序列九。林舟已是序列七。" },
        { chapter: 2, text: "林舟退回序列九，状态不稳。" },
      ],
      ["林舟"],
      {
        powerSystems: [
          {
            id: "seq",
            name: "魔药序列",
            direction: "descending",
            ranks: [
              { id: "r9", name: "序列九", order: 9, aliases: ["占卜家"] },
              { id: "r7", name: "序列七", order: 7 },
            ],
            allowRegressionPhrases: ["封印降阶"],
          },
        ],
      },
    )
    expect(findings.length).toBeGreaterThanOrEqual(1)
  })
})
