// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { BookRules } from "@/lib/novel/canon"
import {
  WAVE_A_UPSERT_BOOK_RULES_KEYS,
  applyWaveABookRulesPatch,
  parseWaveABookRulesParams,
} from "./planning-write-book-rules-wave-a"

describe("planning-write-book-rules-wave-a", () => {
  it("parses valid Wave A fields and rejects invalid types/ranges/unknown keys", () => {
    expect(WAVE_A_UPSERT_BOOK_RULES_KEYS).toContain("maxRevisionRounds")
    const parsed = parseWaveABookRulesParams(
      {
        maxRevisionRounds: 10,
        stagnationFuseWindow: 4,
        minOverallScore: 8.756,
        minDimensionScore: 7.2,
        requireAllSixDimensions: true,
        blockReadyOnQualityWarning: false,
        punctuationPolicy: {
          narrationExclamationMaxPerK: 0,
          dialogueExclamationMaxPerK: 12.345,
          allowNarrationExclamation: false,
        },
      },
      "rules.upsert_book_rules",
    )
    expect(parsed.hasAny).toBe(true)
    expect(parsed.minOverallScore).toBe(8.76)
    expect(parsed.punctuationPolicy?.dialogueExclamationMaxPerK).toBe(12.35)

    expect(parseWaveABookRulesParams({}, "rules.upsert_book_rules").hasAny).toBe(false)

    expect(() => parseWaveABookRulesParams({ maxRevisionRounds: 4 }, "t")).toThrow()
    expect(() => parseWaveABookRulesParams({ stagnationFuseWindow: 7 }, "t")).toThrow()
    expect(() => parseWaveABookRulesParams({ minOverallScore: 11 }, "t")).toThrow()
    expect(() => parseWaveABookRulesParams({ minDimensionScore: -1 }, "t")).toThrow()
    expect(() => parseWaveABookRulesParams({ requireAllSixDimensions: "yes" }, "t")).toThrow()
    expect(() => parseWaveABookRulesParams({ blockReadyOnQualityWarning: 1 }, "t")).toThrow()
    expect(() => parseWaveABookRulesParams({ punctuationPolicy: [] }, "t")).toThrow()
    expect(() => parseWaveABookRulesParams({ punctuationPolicy: { extra: 1 } }, "t")).toThrow()
    expect(() => parseWaveABookRulesParams({ punctuationPolicy: { narrationExclamationMaxPerK: 101 } }, "t")).toThrow()
    expect(() => parseWaveABookRulesParams({ punctuationPolicy: { allowNarrationExclamation: "no" } }, "t")).toThrow()
  })

  it("applies Wave A patch in merge and replace modes", () => {
    const base: BookRules = {
      version: "1.0",
      prohibitions: [],
      allowedDeviations: [],
      maxRevisionRounds: 8,
      stagnationFuseWindow: 3,
      minOverallScore: 8.5,
      minDimensionScore: 7,
      requireAllSixDimensions: true,
      blockReadyOnQualityWarning: true,
      punctuationPolicy: {
        allowNarrationExclamation: false,
        narrationExclamationMaxPerK: 0,
      },
    }
    const merged: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    applyWaveABookRulesPatch(merged, base, undefined, "merge")
    expect(merged.maxRevisionRounds).toBe(8)
    expect(merged.punctuationPolicy).toEqual(base.punctuationPolicy)

    const mergedWithPatch: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    applyWaveABookRulesPatch(
      mergedWithPatch,
      base,
      parseWaveABookRulesParams(
        { punctuationPolicy: { dialogueExclamationMaxPerK: 15 } },
        "rules.upsert_book_rules",
      ),
      "merge",
    )
    expect(mergedWithPatch.punctuationPolicy).toEqual({
      allowNarrationExclamation: false,
      narrationExclamationMaxPerK: 0,
      dialogueExclamationMaxPerK: 15,
    })

    const replaced: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    applyWaveABookRulesPatch(
      replaced,
      base,
      parseWaveABookRulesParams({ maxRevisionRounds: 12 }, "rules.upsert_book_rules"),
      "replace",
    )
    expect(replaced.maxRevisionRounds).toBe(12)
    expect(replaced.minOverallScore).toBeUndefined()
    expect(replaced.punctuationPolicy).toBeUndefined()

    const replacedPolicy: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    applyWaveABookRulesPatch(
      replacedPolicy,
      base,
      parseWaveABookRulesParams({ punctuationPolicy: { allowNarrationExclamation: true } }, "rules.upsert_book_rules"),
      "replace",
    )
    expect(replacedPolicy.punctuationPolicy).toEqual({ allowNarrationExclamation: true })
  })
})
