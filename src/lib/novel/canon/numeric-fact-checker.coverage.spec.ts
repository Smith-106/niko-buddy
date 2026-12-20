// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  extractNumericFacts,
  extractResourceFlowEvents,
  reconcileResourceFlowEvents,
  runNumericFactCheck,
  type ResourceFlowEvent,
} from "./numeric-fact-checker"

describe("numeric-fact-checker (Wave 30 branch coverage)", () => {
  it("extractNumericFacts 覆盖 NON_STOCK_STRIKE_RE 与 DELTA_GAIN_VERB_RE 角色分类及溢出数值跳过", () => {
    const huge = "9".repeat(310)
    const text = [
      "林澈挥出3把飞刀，斩出2次剑气。",
      "林澈获得50元赏金，又捡到4枚灵石。",
      `林澈持有${huge}元虚数。`,
      "林澈持有80元现金，旁观10元标价。",
    ].join("\n")

    const facts = extractNumericFacts(text, 1, ["林澈"])
    const strikeKnife = facts.find((f) => f.unit === "把" && f.rawValue === "3")
    expect(strikeKnife?.role).toBe("delta_loss")
    const gainMoney = facts.find((f) => f.unit === "元" && f.rawValue === "50")
    expect(gainMoney?.role).toBe("delta_gain")
    const stockMoney = facts.find((f) => f.unit === "元" && f.rawValue === "80")
    expect(stockMoney?.role).toBe("stock")
    const plainMoney = facts.find((f) => f.unit === "元" && f.rawValue === "10")
    expect(plainMoney?.role).toBe("stock")
    expect(facts.some((f) => f.rawValue === huge)).toBe(false)
  })

  it("extractResourceFlowEvents 覆盖空白文本、溢出数值跳过、无主语回退未知、前置名词推断与无品类 evidence", () => {
    expect(extractResourceFlowEvents("   \n\t ", 1)).toEqual([])

    const huge = "9".repeat(310)
    const events = extractResourceFlowEvents(
      [
        `林澈消耗${huge}枚灵石。`,
        "消耗3枚。",
        "林澈消耗灵石5枚了。",
        "林澈剩余银票2张。",
        "林澈消耗1枚的。",
      ].join("\n"),
      2,
      ["林澈"],
    )

    // 溢出项被跳过
    expect(events.some((e) => e.rawValue === huge)).toBe(false)

    // 无主语 -> "未知"，且无前后品类 -> resource === unit，evidence 不重复拼接 unit
    const unknownEv = events.find((e) => e.amount === 3 && e.unit === "枚")
    expect(unknownEv).toBeDefined()
    expect(unknownEv?.subject).toBe("未知")
    expect(unknownEv?.resource).toBe("枚")
    expect(unknownEv?.evidence).toBe("ch2:未知:loss=3枚")

    // tail 为噪声词 "了" 时从 clauseBefore 推断出前置名词 "灵石"
    const beforeNounEv = events.find((e) => e.amount === 5 && e.unit === "枚")
    expect(beforeNounEv?.resource).toBe("灵石")
    expect(beforeNounEv?.evidence).toBe("ch2:林澈:loss=5枚灵石")

    const beforeTicketEv = events.find((e) => e.amount === 2 && e.unit === "张")
    expect(beforeTicketEv?.resource).toBe("银票")
  })

  it("reconcileResourceFlowEvents 覆盖无显式品类名回退 unit、多品类分桶、纯 stock 跳过与正净增减不平账文案", () => {
    const events: ResourceFlowEvent[] = [
      // 1) 无显式品类名（resource === unit = "发"），且正净增减不平账（pendingDelta >= 0 -> "+4"）
      {
        chapter: 1,
        offset: 0,
        subject: "林澈",
        resource: "发",
        unit: "发",
        kind: "stock",
        amount: 10,
        delta: 0,
        rawValue: "10",
        evidence: "ch1:林澈:stock=10发",
      },
      {
        chapter: 2,
        offset: 0,
        subject: "林澈",
        resource: "发",
        unit: "发",
        kind: "gain",
        amount: 4,
        delta: 4,
        rawValue: "4",
        evidence: "ch2:林澈:gain=4发",
      },
      {
        chapter: 2,
        offset: 20,
        subject: "林澈",
        resource: "发",
        unit: "发",
        kind: "stock",
        amount: 12,
        delta: 0,
        rawValue: "12",
        evidence: "ch2:林澈:stock=12发",
      },
      // 2) 同 (subject, unit) = ("林澈", "枚") 下含两个显式不同品类（灵石 / 铜钱）
      //    灵石有 gain + stock -> 平账；铜钱仅有 stock -> !hasActionDelta 跳过
      {
        chapter: 1,
        offset: 0,
        subject: "林澈",
        resource: "灵石",
        unit: "枚",
        kind: "stock",
        amount: 10,
        delta: 0,
        rawValue: "10",
        evidence: "ch1:林澈:stock=10枚灵石",
      },
      {
        chapter: 2,
        offset: 0,
        subject: "林澈",
        resource: "灵石",
        unit: "枚",
        kind: "loss",
        amount: 3,
        delta: -3,
        rawValue: "3",
        evidence: "ch2:林澈:loss=3枚灵石",
      },
      {
        chapter: 2,
        offset: 10,
        subject: "林澈",
        resource: "灵石",
        unit: "枚",
        kind: "stock",
        amount: 7,
        delta: 0,
        rawValue: "7",
        evidence: "ch2:林澈:stock=7枚灵石",
      },
      {
        chapter: 1,
        offset: 30,
        subject: "林澈",
        resource: "铜钱",
        unit: "枚",
        kind: "stock",
        amount: 5,
        delta: 0,
        rawValue: "5",
        evidence: "ch1:林澈:stock=5枚铜钱",
      },
      {
        chapter: 2,
        offset: 30,
        subject: "林澈",
        resource: "铜钱",
        unit: "枚",
        kind: "stock",
        amount: 9,
        delta: 0,
        rawValue: "9",
        evidence: "ch2:林澈:stock=9枚铜钱",
      },
    ]

    const report = reconcileResourceFlowEvents(events)
    expect(report.checkedPairs).toBe(2)
    expect(report.balancedPairs).toBe(1)
    expect(report.discrepancies).toHaveLength(1)
    expect(report.discrepancies[0]?.resource).toBe("发")
    expect(report.discrepancies[0]?.message).toContain("+4")
    expect(report.discrepancies[0]?.diff).toBe(-2)

    // 端到端 runNumericFactCheck 忽略 strike / gain 动作增量，仅报告实际正净增减不平账
    const findings = runNumericFactCheck(
      [
        { chapter: 1, text: "林澈还有10发，林澈挥出2把剑。" },
        { chapter: 2, text: "林澈补充4发，随后剩下12发。" },
      ],
      ["林澈"],
    )
    expect(findings.some((f) => f.message.includes("+4"))).toBe(true)
  })
})
