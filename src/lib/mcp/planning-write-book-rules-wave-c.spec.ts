// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { EMPTY_BOOK_RULES, type BookRules } from "@/lib/novel/canon"
import {
  applyWaveCBookRulesPatch,
  parseWaveCBookRulesParams,
} from "./planning-write-book-rules-wave-c"

describe("planning-write-book-rules-wave-c", () => {
  it("parses valid Wave C params and rejects invalid inputs", () => {
    const parsed = parseWaveCBookRulesParams(
      {
        purgeTerms: [" 旧词甲 ", "旧词甲", "旧词乙"],
        spoilerGuards: [{ term: "真相", unlockChapter: 12, severity: "warn", reason: "反转" }],
        forbidAsciiAndDigitsUntilChapter: 5,
        forbidEmDash: true,
        forbidEllipsis: false,
        requireStyle07Immersion: true,
        paragraphRhythmPolicy: { enabled: true, minParaSdError: 25, maxOpeningRepeatCount: 2 },
      },
      "rules.upsert_book_rules",
    )
    expect(parsed.hasAny).toBe(true)
    expect(parsed.purgeTerms).toEqual(["旧词甲", "旧词乙"])
    expect(parsed.spoilerGuards).toEqual([
      { term: "真相", unlockChapter: 12, severity: "warn", reason: "反转" },
    ])
    expect(parsed.forbidAsciiAndDigitsUntilChapter).toBe(5)
    expect(parsed.forbidEmDash).toBe(true)
    expect(parsed.forbidEllipsis).toBe(false)
    expect(parsed.requireStyle07Immersion).toBe(true)
    expect(parsed.paragraphRhythmPolicy).toEqual({
      enabled: true,
      minParaSdError: 25,
      maxOpeningRepeatCount: 2,
    })

    const fullPolicy = parseWaveCBookRulesParams(
      {
        paragraphRhythmPolicy: {
          enabled: false,
          minParaSdError: 10,
          minParaSdWarn: 20,
          minParaAvgChars: 45,
          maxNonDialogueParaChars: 350,
          maxConsecutiveShortParas: 4,
          shortParaThresholdChars: 25,
          maxOpeningRepeatCount: 3,
        },
      },
      "rules.upsert_book_rules",
    )
    expect(fullPolicy.paragraphRhythmPolicy).toEqual({
      enabled: false,
      minParaSdError: 10,
      minParaSdWarn: 20,
      minParaAvgChars: 45,
      maxNonDialogueParaChars: 350,
      maxConsecutiveShortParas: 4,
      shortParaThresholdChars: 25,
      maxOpeningRepeatCount: 3,
    })

    expect(() => parseWaveCBookRulesParams({ purgeTerms: "bad" }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ purgeTerms: [""] }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ spoilerGuards: "bad" }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ spoilerGuards: [{ term: "a", unlockChapter: 1, extra: 1 }] }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ spoilerGuards: [{ term: "a", unlockChapter: 1, severity: "bad" }] }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ spoilerGuards: [{ term: "a", unlockChapter: 1, reason: "\n" }] }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ forbidEmDash: "true" }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ forbidAsciiAndDigitsUntilChapter: 0 }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ paragraphRhythmPolicy: { unknown: 1 } }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ paragraphRhythmPolicy: "bad" }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ paragraphRhythmPolicy: { minParaSdError: Number.NaN } }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ paragraphRhythmPolicy: { minParaSdWarn: -1 } }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ spoilerGuards: ["bad"] }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ spoilerGuards: [{ term: " ", unlockChapter: 1 }] }, "t")).toThrow()
    expect(() => parseWaveCBookRulesParams({ spoilerGuards: [{ term: "a", unlockChapter: 1, reason: "  " }] }, "t")).not.toThrow()
  })

  it("merges and replaces Wave C fields accurately", () => {
    const base: BookRules = {
      ...EMPTY_BOOK_RULES,
      purgeTerms: ["旧词A"],
      spoilerGuards: [{ term: "秘密1", unlockChapter: 5 }],
      forbidEmDash: true,
      forbidEllipsis: true,
      forbidAsciiAndDigitsUntilChapter: 3,
      requireStyle07Immersion: true,
      paragraphRhythmPolicy: { enabled: true, minParaSdError: 30 },
    }
    const patch = parseWaveCBookRulesParams(
      {
        purgeTerms: ["旧词B"],
        spoilerGuards: [{ term: "秘密2", unlockChapter: 9 }],
        forbidEmDash: false,
        paragraphRhythmPolicy: { maxOpeningRepeatCount: 3 },
      },
      "rules.upsert_book_rules",
    )

    const merged: BookRules = { ...EMPTY_BOOK_RULES }
    applyWaveCBookRulesPatch(merged, base, patch, "merge")
    expect(merged.purgeTerms).toEqual(["旧词A", "旧词B"])
    expect(merged.spoilerGuards).toHaveLength(2)
    expect(merged.forbidEmDash).toBe(false)
    expect(merged.forbidEllipsis).toBe(true)
    expect(merged.paragraphRhythmPolicy).toEqual({
      enabled: true,
      minParaSdError: 30,
      maxOpeningRepeatCount: 3,
    })

    const preserved: BookRules = { ...EMPTY_BOOK_RULES }
    applyWaveCBookRulesPatch(preserved, base, undefined, "merge")
    expect(preserved.purgeTerms).toEqual(["旧词A"])
    expect(preserved.spoilerGuards).toEqual([{ term: "秘密1", unlockChapter: 5 }])
    expect(preserved.paragraphRhythmPolicy).toEqual({ enabled: true, minParaSdError: 30 })

    const emptyPatch = parseWaveCBookRulesParams({}, "rules.upsert_book_rules")
    expect(emptyPatch.hasAny).toBe(false)

    const mergedFromEmpty: BookRules = { ...EMPTY_BOOK_RULES }
    applyWaveCBookRulesPatch(mergedFromEmpty, { ...EMPTY_BOOK_RULES }, patch, "merge")
    expect(mergedFromEmpty.purgeTerms).toEqual(["旧词B"])
    expect(mergedFromEmpty.spoilerGuards).toEqual([{ term: "秘密2", unlockChapter: 9 }])
    expect(mergedFromEmpty.paragraphRhythmPolicy).toEqual({ maxOpeningRepeatCount: 3 })

    const replacedEmpty: BookRules = { ...EMPTY_BOOK_RULES }
    applyWaveCBookRulesPatch(replacedEmpty, base, undefined, "replace")
    expect(replacedEmpty.purgeTerms).toBeUndefined()
    expect(replacedEmpty.spoilerGuards).toBeUndefined()
    expect(replacedEmpty.paragraphRhythmPolicy).toBeUndefined()

    const replaced: BookRules = { ...EMPTY_BOOK_RULES }
    applyWaveCBookRulesPatch(replaced, base, patch, "replace")
    expect(replaced.purgeTerms).toEqual(["旧词B"])
    expect(replaced.spoilerGuards).toEqual([{ term: "秘密2", unlockChapter: 9 }])
    expect(replaced.forbidEllipsis).toBeUndefined()
  })
})
