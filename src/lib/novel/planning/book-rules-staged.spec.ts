// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  attachNormalizedStagedProhibitions,
  filterActiveStagedProhibitions,
  normalizeStagedProhibitions,
  stagedProhibitionsToPromptLines,
  validateStagedProhibitionsSchema,
  type StagedProhibitionRule,
} from "./book-rules-staged"
import {
  bookRulesToPromptFragment,
  EMPTY_BOOK_RULES,
  normalizeBookRules,
  validateBookRulesSchema,
  type BookRules,
} from "./book-rules"

describe("book-rules-staged (W2-4)", () => {
  it("normalizes staged prohibitions defensively, swaps inverted ranges, and deduplicates IDs", () => {
    expect(normalizeStagedProhibitions(null)).toEqual([])
    expect(normalizeStagedProhibitions("bad")).toEqual([])

    const normalized = normalizeStagedProhibitions([
      null,
      [],
      { id: "empty", rule: "   " },
      { id: "non-string", rule: 123 },
      { id: "r1", rule: " 前期禁止亮出底牌 ", fromChapter: 30.8, toChapter: 10.2, phaseLabel: " 第一卷 " },
      { id: "r1", rule: "重复 ID 自动加后缀", fromChapter: 31 },
      { rule: "无 ID 自动生成", toChapter: 50 },
      { id: "r1", rule: "第三次重复 ID", fromChapter: 0, toChapter: -2 },
    ])

    expect(normalized).toEqual([
      { id: "r1", rule: "前期禁止亮出底牌", fromChapter: 10, toChapter: 30, phaseLabel: "第一卷" },
      { id: "r1-2", rule: "重复 ID 自动加后缀", fromChapter: 31 },
      { id: "staged-7", rule: "无 ID 自动生成", toChapter: 50 },
      { id: "r1-3", rule: "第三次重复 ID" },
    ])
  })

  it("validates stagedProhibitions schema in book-rules.json", () => {
    expect(validateStagedProhibitionsSchema(undefined)).toEqual([])
    expect(validateStagedProhibitionsSchema("not-array")).toHaveLength(1)
    expect(validateStagedProhibitionsSchema([null, { id: "a", rule: "" }, { id: "b", rule: "合法规则" }])).toHaveLength(2)

    const validSchema = validateBookRulesSchema({
      version: "1.1",
      prohibitions: [],
      allowedDeviations: [],
      stagedProhibitions: [{ id: "s1", fromChapter: 1, toChapter: 20, phaseLabel: "开篇", rule: "不得突破金丹" }],
    })
    expect(validSchema.valid).toBe(true)

    const invalidSchema = validateBookRulesSchema({
      version: "1.1",
      stagedProhibitions: [{ id: "s1", rule: "" }],
    })
    expect(invalidSchema.valid).toBe(false)
  })

  it("filters active staged prohibitions by target chapter and renders prompt lines", () => {
    const rules: StagedProhibitionRule[] = [
      { id: "s1", phaseLabel: "新手期", fromChapter: 1, toChapter: 20, rule: "禁止使用高阶功法" },
      { id: "s2", fromChapter: 21, rule: "禁止回到新手村" },
      { id: "s3", toChapter: 15, rule: "禁止揭示师父真实身份" },
      { id: "s4", rule: "全书阶段通用提醒" },
    ]

    expect(filterActiveStagedProhibitions(undefined, 10)).toEqual([])
    expect(filterActiveStagedProhibitions(rules)).toHaveLength(4)
    expect(filterActiveStagedProhibitions(rules, 10).map((r) => r.id)).toEqual(["s1", "s3", "s4"])
    expect(filterActiveStagedProhibitions(rules, 18).map((r) => r.id)).toEqual(["s1", "s4"])
    expect(filterActiveStagedProhibitions(rules, 25).map((r) => r.id)).toEqual(["s2", "s4"])

    const linesCh10 = stagedProhibitionsToPromptLines(rules, 10)
    expect(linesCh10).toHaveLength(1)
    expect(linesCh10[0]).toContain("第10章生效")
    expect(linesCh10[0]).toContain("[新手期 · 第1-20章] 禁止使用高阶功法")
    expect(linesCh10[0]).toContain("[至第15章] 禁止揭示师父真实身份")
    expect(linesCh10[0]).toContain("全书阶段通用提醒")

    const linesAll = stagedProhibitionsToPromptLines(rules)
    expect(linesAll[0]).toContain("[第21章起] 禁止回到新手村")
    expect(linesAll[0]).not.toContain("章生效")
    expect(stagedProhibitionsToPromptLines([], 10)).toEqual([])
  })

  it("integrates cleanly with normalizeBookRules and bookRulesToPromptFragment", () => {
    const emptyClone: BookRules = { ...EMPTY_BOOK_RULES }
    expect(attachNormalizedStagedProhibitions(emptyClone, []).stagedProhibitions).toBeUndefined()

    const normalized = normalizeBookRules({
      version: "1.1",
      prohibitions: ["禁止穿越词"],
      allowedDeviations: [],
      stagedProhibitions: [
        { id: "vol1", fromChapter: 1, toChapter: 10, phaseLabel: "第一卷", rule: "主角不能离开青云镇" },
        { id: "vol2", fromChapter: 11, toChapter: 30, phaseLabel: "第二卷", rule: "严禁动用魔剑" },
      ],
    })
    expect(normalized?.stagedProhibitions).toHaveLength(2)

    const ch5Prompt = bookRulesToPromptFragment(normalized!, 5)
    expect(ch5Prompt).toContain("主角不能离开青云镇")
    expect(ch5Prompt).not.toContain("严禁动用魔剑")

    const ch15Prompt = bookRulesToPromptFragment(normalized!, 15)
    expect(ch15Prompt).not.toContain("主角不能离开青云镇")
    expect(ch15Prompt).toContain("严禁动用魔剑")
  })
})
