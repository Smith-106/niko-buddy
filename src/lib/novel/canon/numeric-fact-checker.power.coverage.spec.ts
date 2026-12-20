import { describe, expect, it } from "vitest"
import type { WorldPowerSystemSpec } from "../planning/world-blueprint"
import {
  checkPowerSystemProgression,
  extractResourceFlowEvents,
  reconcileResourceFlowEvents,
  runNumericFactCheck,
} from "./numeric-fact-checker"

function makePowerSystem(overrides: Partial<WorldPowerSystemSpec> = {}): WorldPowerSystemSpec {
  return {
    id: "ps-1",
    name: "修仙境界",
    direction: "ascending",
    ranks: [
      { id: "r1", name: "练气", order: 1, forbidAbilityTerms: ["御剑飞行", "   "] },
      { id: "r2", name: "筑基", order: 2, aliases: ["筑基境"] },
      { id: "r3", name: "金丹", order: 3 },
    ],
    allowRegressionPhrases: ["自废修为", "梦境"],
    ...overrides,
  }
}

describe("numeric-fact-checker power & resource extra coverage", () => {
  it("handles empty ranks, blank rank names, empty knownSubjects, and unmatched knownSubjects", () => {
    const emptyRes = checkPowerSystemProgression(
      [{ chapter: 1, text: "主角踏入练气初期。" }],
      ["林凡"],
      [
        makePowerSystem({ id: "empty", ranks: [] }),
        makePowerSystem({ id: "blank", ranks: [{ id: "b1", name: "   ", order: 1 }] }),
      ],
    )
    expect(emptyRes.findings).toEqual([])

    const noSubjectMatch = checkPowerSystemProgression(
      [{ chapter: 1, text: "远方传来筑基巅峰的气息。" }],
      ["林凡"],
      [makePowerSystem()],
    )
    expect(noSubjectMatch.findings).toEqual([])

    const defaultSubjects = checkPowerSystemProgression(
      [
        { chapter: 1, text: "无人知晓此地竟藏着筑基大圆满强者。他此刻已是练气3层，又突破至练气十层，随后他忽然跌回练气2层。" },
      ],
      [],
      [makePowerSystem()],
    )
    expect(defaultSubjects.findings.some((f) => f.message.includes("回退"))).toBe(true)
  })

  it("covers stage sublevels, numeric/CN sublevels, descending direction, forbidden abilities, exemptions, and covered ordinal spans", () => {
    const descSystem = makePowerSystem({
      id: "desc-1",
      name: "序列途径",
      direction: "descending",
      ranks: [
        { id: "s9", name: "学徒", order: 9, forbidAbilityTerms: ["空间跳跃", " "] },
        { id: "s8", name: "戏法大师", order: 8 },
        { id: "s7", name: "占星人", order: 7 },
      ],
      allowRegressionPhrases: ["封印压制"],
    })

    const chapters = [
      { chapter: 1, text: "林凡晋升戏法大师中期，同章却写成学徒初期。" },
      { chapter: 2, text: "林凡在封印压制下暂时跌回学徒后期，随后在封印压制下尝试空间跳跃未果。" },
      { chapter: 3, text: "林凡处于学徒3层，竟当场施展空间跳跃逃离！" },
      { chapter: 4, text: "林凡再破学徒五层。" },
    ]

    const findings = runNumericFactCheck(chapters, ["林凡"], { powerSystems: [descSystem] })
    expect(findings.some((f) => f.message.includes("回退"))).toBe(true)
    expect(findings.some((f) => f.message.includes("越阶禁词「空间跳跃」"))).toBe(true)
  })

  it("covers reconcileResourceFlowEvents with empty list, stock-only events, and multi-resource splitting under same unit", () => {
    expect(reconcileResourceFlowEvents([]).checkedPairs).toBe(0)

    const stockOnly = extractResourceFlowEvents("林凡清点剩下10枚灵石。林凡又盘点剩余10枚灵石。", 1, ["林凡"])
    expect(reconcileResourceFlowEvents(stockOnly).checkedPairs).toBe(0)

    const mixedEvents = [
      ...extractResourceFlowEvents("林凡清点存有10枚灵石。林凡清点存有5枚铜钱。", 1, ["林凡"]),
      ...extractResourceFlowEvents("林凡消耗2枚灵石，剩下8枚灵石。林凡消耗1枚铜钱，剩下2枚铜钱。", 2, ["林凡"]),
    ]
    const report = reconcileResourceFlowEvents(mixedEvents)
    expect(report.checkedPairs).toBe(2)
    expect(report.balancedPairs).toBe(1)
    expect(report.discrepancies.length).toBe(1)
    expect(report.discrepancies[0]?.resource).toBe("铜钱")
  })
})
