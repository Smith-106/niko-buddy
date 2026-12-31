// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  EMPTY_BOOK_RULES,
  bookRulesToPromptFragment,
  evaluateBookRulesMechanicalPreflight,
  normalizeBookRules,
  validateAgainstBookRules,
  validateBookRulesSchema,
} from "./book-rules"
import {
  MAX_SPOILER_GUARDS_PER_VOLUME,
  MAX_SPOILER_GUARDS_TOTAL,
  attachNormalizedWaveCBookRules,
  compileSpoilerGuardsFromOutline,
  validateWaveCBookRulesChapter,
  validateWaveCBookRulesSchema,
  waveCBookRulesToPromptLines,
} from "./book-rules-wave-c"

describe("book-rules-wave-c", () => {
  it("normalizes valid Wave C fields and ignores invalid entries", () => {
    const rules = normalizeBookRules({
      version: "1.1",
      purgeTerms: [" 废稿旧名 ", "", "废稿旧名", 123],
      spoilerGuards: [
        { term: "真凶林某", unlockChapter: 15, severity: "error", reason: "主线反转" },
        { term: "真凶林某", unlockChapter: 15 },
        { term: "", unlockChapter: 5 },
        { term: "无效", unlockChapter: 0 },
        "bad",
        { term: "软剧透", unlockChapter: 8, severity: "warn" },
      ],
      forbidAsciiAndDigitsUntilChapter: 3.9,
      forbidEmDash: true,
      forbidEllipsis: false,
      requireStyle07Immersion: true,
      paragraphRhythmPolicy: {
        enabled: true,
        minParaSdError: 28,
        minParaSdWarn: 34,
        minParaAvgChars: 42,
        maxNonDialogueParaChars: 360,
        maxConsecutiveShortParas: 4,
        shortParaThresholdChars: 18,
        maxOpeningRepeatCount: 2,
      },
    })
    expect(rules).not.toBeNull()
    expect(rules?.purgeTerms).toEqual(["废稿旧名"])
    expect(rules?.spoilerGuards).toEqual([
      { term: "真凶林某", unlockChapter: 15, severity: "error", reason: "主线反转" },
      { term: "软剧透", unlockChapter: 8, severity: "warn" },
    ])
    expect(rules?.forbidAsciiAndDigitsUntilChapter).toBe(3)
    expect(rules?.forbidEmDash).toBe(true)
    expect(rules?.forbidEllipsis).toBe(false)
    expect(rules?.requireStyle07Immersion).toBe(true)
    expect(rules?.paragraphRhythmPolicy).toMatchObject({
      enabled: true,
      minParaSdError: 28,
      minParaSdWarn: 34,
      minParaAvgChars: 42,
      maxNonDialogueParaChars: 360,
      maxConsecutiveShortParas: 4,
      shortParaThresholdChars: 18,
      maxOpeningRepeatCount: 2,
    })

    // Non-record policy is safely ignored
    const clean = attachNormalizedWaveCBookRules({ ...EMPTY_BOOK_RULES }, {
      paragraphRhythmPolicy: "invalid",
      forbidAsciiAndDigitsUntilChapter: 0,
    })
    expect(clean.paragraphRhythmPolicy).toBeUndefined()
    expect(clean.forbidAsciiAndDigitsUntilChapter).toBeUndefined()

    const outOfRange = attachNormalizedWaveCBookRules({ ...EMPTY_BOOK_RULES }, {
      paragraphRhythmPolicy: {
        enabled: "yes",
        minParaSdError: 9999,
        minParaSdWarn: -5,
        minParaAvgChars: 0,
        maxNonDialogueParaChars: 10,
        maxConsecutiveShortParas: 999,
        shortParaThresholdChars: 0,
        maxOpeningRepeatCount: 99,
      },
      forbidAsciiAndDigitsUntilChapter: "bad",
    })
    expect(outOfRange.paragraphRhythmPolicy).toBeUndefined()
    expect(outOfRange.forbidAsciiAndDigitsUntilChapter).toBeUndefined()
  })

  it("validates schema errors for all Wave C fields", () => {
    expect(validateWaveCBookRulesSchema({})).toEqual([])
    const bad = validateWaveCBookRulesSchema({
      purgeTerms: [123],
      spoilerGuards: "not-array",
      forbidAsciiAndDigitsUntilChapter: 0,
      forbidEmDash: "yes",
      forbidEllipsis: 1,
      requireStyle07Immersion: null,
      paragraphRhythmPolicy: "nope",
    })
    expect(bad.map((i) => i.path)).toEqual([
      "purgeTerms",
      "spoilerGuards",
      "forbidAsciiAndDigitsUntilChapter",
      "forbidEmDash",
      "forbidEllipsis",
      "requireStyle07Immersion",
      "paragraphRhythmPolicy",
    ])

    const nested = validateWaveCBookRulesSchema({
      spoilerGuards: [
        "bad",
        { term: "", unlockChapter: 0, severity: "critical", reason: 42 },
      ],
      paragraphRhythmPolicy: {
        enabled: "true",
        minParaSdError: -1,
        maxNonDialogueParaChars: 12.5,
      },
    })
    expect(nested.some((i) => i.path === "spoilerGuards[0]")).toBe(true)
    expect(nested.some((i) => i.path === "spoilerGuards[1].term")).toBe(true)
    expect(nested.some((i) => i.path === "spoilerGuards[1].unlockChapter")).toBe(true)
    expect(nested.some((i) => i.path === "spoilerGuards[1].severity")).toBe(true)
    expect(nested.some((i) => i.path === "spoilerGuards[1].reason")).toBe(true)
    expect(nested.some((i) => i.path === "paragraphRhythmPolicy.enabled")).toBe(true)
    expect(nested.some((i) => i.path === "paragraphRhythmPolicy.minParaSdError")).toBe(true)
    expect(nested.some((i) => i.path === "paragraphRhythmPolicy.maxNonDialogueParaChars")).toBe(true)

    const schema = validateBookRulesSchema({
      version: "1.1",
      purgeTerms: ["旧词"],
      paragraphRhythmPolicy: { enabled: true },
    })
    expect(schema.valid).toBe(true)
  })

  it("enforces purgeTerms (ignoring allowedDeviations), spoilerGuards, ascii/digits, emDash, and ellipsis", () => {
    const rules = {
      ...EMPTY_BOOK_RULES,
      allowedDeviations: ["旧设定残词"],
      purgeTerms: ["旧设定残词"],
      spoilerGuards: [
        { term: "幕后真凶", unlockChapter: 10, severity: "error" as const, reason: "第十章揭晓" },
        { term: "暗线密室", unlockChapter: 6, severity: "warn" as const },
      ],
      forbidAsciiAndDigitsUntilChapter: 3,
      forbidEmDash: true,
      forbidEllipsis: true,
    }

    const ch2 = validateWaveCBookRulesChapter(
      rules,
      "他提到旧设定残词，还看到了幕后真凶与暗线密室，门口写着HP99——等等……",
      2,
    )
    expect(ch2.map((f) => f.code)).toEqual([
      "purge_term_hit",
      "spoiler_guard_hit",
      "spoiler_guard_hit",
      "ascii_digits_forbidden_hit",
      "em_dash_forbidden_hit",
      "ellipsis_forbidden_hit",
    ])
    expect(ch2.find((f) => f.term === "旧设定残词")?.severity).toBe("error")
    expect(ch2.find((f) => f.term === "暗线密室")?.severity).toBe("warn")

    const ch10 = validateWaveCBookRulesChapter(rules, "幕后真凶现身，编号A1。", 10)
    expect(ch10).toEqual([])

    const viaMain = validateAgainstBookRules(rules, "旧设定残词与幕后真凶", 2)
    expect(viaMain.verdict).toBe("violate")

    const preflight = evaluateBookRulesMechanicalPreflight(
      { ...rules, fanficMode: "canon" },
      "幕后真凶现身",
      [],
      true,
      undefined,
      2,
    )
    expect(preflight.validation.verdict).toBe("violate")
  })

  it("renders prompt lines filtered by targetChapter", () => {
    const rules = {
      ...EMPTY_BOOK_RULES,
      purgeTerms: ["残词甲"],
      spoilerGuards: [
        { term: "秘密一", unlockChapter: 5 },
        { term: "秘密二", unlockChapter: 12 },
      ],
      forbidAsciiAndDigitsUntilChapter: 4,
      forbidEmDash: true,
      forbidEllipsis: true,
      requireStyle07Immersion: true,
    }
    const ch6 = waveCBookRulesToPromptLines(rules, 6)
    expect(ch6.some((l) => l.includes("残词甲"))).toBe(true)
    expect(ch6.some((l) => l.includes("秘密一"))).toBe(false)
    expect(ch6.some((l) => l.includes("秘密二"))).toBe(true)
    expect(ch6.some((l) => l.includes("ASCII"))).toBe(false)
    expect(ch6.some((l) => l.includes("破折号"))).toBe(true)
    expect(ch6.some((l) => l.includes("省略号"))).toBe(true)
    expect(ch6.some((l) => l.includes("STYLE-07"))).toBe(true)

    const fragment = bookRulesToPromptFragment(rules, 2)
    expect(fragment).toContain("秘密一")
    expect(fragment).toContain("ASCII")

    const allCh = waveCBookRulesToPromptLines(rules, undefined)
    expect(allCh.some((l) => l.includes("秘密一"))).toBe(true)
    expect(allCh.some((l) => l.includes("ASCII"))).toBe(true)

    const schemaWithValidPolicy = validateWaveCBookRulesSchema({
      paragraphRhythmPolicy: {
        enabled: true,
        minParaSdError: 30,
        minParaSdWarn: 35,
        minParaAvgChars: 45,
        maxNonDialogueParaChars: 350,
        maxConsecutiveShortParas: 3,
        shortParaThresholdChars: 20,
        maxOpeningRepeatCount: 2,
      },
    })
    expect(schemaWithValidPolicy).toEqual([])
  })

  it("#220-2: supports spoilerGuards requireAt, aliases, excludePattern, volume sharding (up to 2000), and outline compilation", () => {
    expect(MAX_SPOILER_GUARDS_PER_VOLUME).toBe(200)
    expect(MAX_SPOILER_GUARDS_TOTAL).toBe(2000)

    const rules = normalizeBookRules({
      version: "1.1",
      spoilerGuards: [
        {
          term: "血河剑尊",
          unlockChapter: 20,
          requireAt: 20,
          aliases: ["血河老祖", "赤剑魔头"],
          excludePattern: "/传闻|古籍记载/",
          volume: 1,
          severity: "error",
          reason: "第一卷终局揭晓",
        },
        {
          term: "九幽玉玺",
          unlockChapter: 15,
          excludePattern: "仿品",
          volume: 2,
          severity: "warn",
        },
      ],
    })!

    // Early chapter: alias hit triggers spoiler_guard_hit
    const ch10AliasHit = validateWaveCBookRulesChapter(rules, "黑衣人冷笑道：“血河老祖早已重临人间！”", 10)
    expect(ch10AliasHit).toHaveLength(1)
    expect(ch10AliasHit[0]?.code).toBe("spoiler_guard_hit")
    expect(ch10AliasHit[0]?.term).toBe("血河老祖")

    // Early chapter: excludePattern (regex & substring) exempts legitimate foreshadowing/fake
    const ch10Exempt = validateWaveCBookRulesChapter(
      rules,
      "古籍记载血河剑尊曾于三百年前陨落。桌上那枚不过是九幽玉玺的仿品。",
      10,
    )
    expect(ch10Exempt).toEqual([])

    // Positive unlock assertion: chapter >= requireAt missing term & aliases -> violation
    const ch20Missing = validateWaveCBookRulesChapter(rules, "众人议论纷纷，却始终无人提起幕后黑手。", 20)
    expect(ch20Missing).toHaveLength(1)
    expect(ch20Missing[0]?.code).toBe("spoiler_guard_hit")
    expect(ch20Missing[0]?.message).toContain("requireAt")

    // Positive unlock assertion satisfied via alias
    const ch20Satisfied = validateWaveCBookRulesChapter(rules, "大殿骤暗，赤剑魔头踏血而来。", 20)
    expect(ch20Satisfied).toEqual([])

    // Prompt lines render requireAt hint
    const promptAt20 = waveCBookRulesToPromptLines(rules, 20)
    expect(promptAt20.some((l) => l.includes("requireAt") && l.includes("血河剑尊"))).toBe(true)

    // Volume sharding breaks 200 global cap (e.g. 2 volumes x 150 = 300 passes)
    const sharded300 = [
      ...Array.from({ length: 150 }, (_, i) => ({ term: `v1-term-${i}`, unlockChapter: 10, volume: 1 })),
      ...Array.from({ length: 150 }, (_, i) => ({ term: `v2-term-${i}`, unlockChapter: 20, volume: 2 })),
    ]
    expect(validateWaveCBookRulesSchema({ spoilerGuards: sharded300 })).toEqual([])
    const normalizedSharded = normalizeBookRules({ version: "1.1", spoilerGuards: sharded300 })
    expect(normalizedSharded?.spoilerGuards).toHaveLength(300)

    // Single volume > 200 fails schema validation
    const overVol = Array.from({ length: 201 }, (_, i) => ({ term: `v1-over-${i}`, unlockChapter: 10, volume: 1 }))
    expect(validateWaveCBookRulesSchema({ spoilerGuards: overVol }).some((i) => i.message.includes("per-volume"))).toBe(true)

    // Invalid requireAt / aliases / excludePattern / volume rejected by schema validator
    const badExtended = validateWaveCBookRulesSchema({
      spoilerGuards: [
        { term: "a", unlockChapter: 5, requireAt: 0, aliases: [""], excludePattern: "/[unclosed/", volume: -1 },
      ],
    })
    expect(badExtended.some((i) => i.path === "spoilerGuards[0].requireAt")).toBe(true)
    expect(badExtended.some((i) => i.path === "spoilerGuards[0].aliases")).toBe(true)
    expect(badExtended.some((i) => i.path === "spoilerGuards[0].excludePattern")).toBe(true)
    expect(badExtended.some((i) => i.path === "spoilerGuards[0].volume")).toBe(true)

    // compileSpoilerGuardsFromOutline
    const outline = [
      "## 第 1 卷 青云初入",
      "- [spoiler: 幕后师尊 | unlock=30 | requireAt=30 | aliases=白衣道人,青云老祖 | exclude=/传言/ | reason=卷末反转]",
      "## 第 2 卷 剑海风云",
      "防剧透：天机残卷（第65章解锁，必现：第65章，别名：残卷秘录、天机图，排除：伪本，警告）",
    ].join("\n")
    const compiled = compileSpoilerGuardsFromOutline(outline)
    expect(compiled).toHaveLength(2)
    expect(compiled[0]).toEqual({
      term: "幕后师尊",
      unlockChapter: 30,
      requireAt: 30,
      aliases: ["白衣道人", "青云老祖"],
      excludePattern: "/传言/",
      volume: 1,
      reason: "卷末反转",
    })
    expect(compiled[1]).toEqual({
      term: "天机残卷",
      unlockChapter: 65,
      requireAt: 65,
      aliases: ["残卷秘录", "天机图"],
      excludePattern: "伪本",
      volume: 2,
      severity: "warn",
    })
  })
})
