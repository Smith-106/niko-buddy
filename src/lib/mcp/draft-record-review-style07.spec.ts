// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { EMPTY_BOOK_RULES } from "@/lib/novel/canon"
import {
  applyStyle07ImmersionAdjudication,
  parseStyle07ImmersionParam,
} from "./draft-record-review-style07"

describe("draft-record-review-style07", () => {
  it("parses strict style07Immersion input and rejects malformed objects", () => {
    expect(parseStyle07ImmersionParam(undefined, "draft.record_review")).toBeNull()
    expect(
      parseStyle07ImmersionParam(
        { emotionalArc: true, sensoryAnchor: true, readerQuestion: false, notes: " 结尾弱 " },
        "draft.record_review",
      ),
    ).toEqual({
      emotionalArc: true,
      sensoryAnchor: true,
      readerQuestion: false,
      notes: "结尾弱",
    })
    expect(() => parseStyle07ImmersionParam("bad", "t")).toThrow()
    expect(() => parseStyle07ImmersionParam({ emotionalArc: true, sensoryAnchor: true, readerQuestion: true, extra: 1 }, "t")).toThrow()
    expect(() => parseStyle07ImmersionParam({ emotionalArc: "yes", sensoryAnchor: true, readerQuestion: true }, "t")).toThrow()
    expect(() => parseStyle07ImmersionParam({ emotionalArc: true, sensoryAnchor: true, readerQuestion: true, notes: "a\0b" }, "t")).toThrow()
    expect(() => parseStyle07ImmersionParam({ emotionalArc: true, sensoryAnchor: true, readerQuestion: true, notes: 123 }, "t")).toThrow()
    expect(() => parseStyle07ImmersionParam({ emotionalArc: true, sensoryAnchor: true, readerQuestion: true, notes: "x".repeat(1001) }, "t")).toThrow()
    expect(
      parseStyle07ImmersionParam(
        { emotionalArc: true, sensoryAnchor: true, readerQuestion: true, notes: "   " },
        "t",
      ),
    ).toEqual({
      emotionalArc: true,
      sensoryAnchor: true,
      readerQuestion: true,
    })
  })

  it("overrides quality to fail when requireStyle07Immersion is enabled and checks are missing or failed", () => {
    const rules = { ...EMPTY_BOOK_RULES, requireStyle07Immersion: true }

    const disabledGates = { consistency: "pass" as const, anti_ai: "pass" as const, quality: "pass" as const }
    expect(
      applyStyle07ImmersionAdjudication({
        bookRules: EMPTY_BOOK_RULES,
        style07Immersion: null,
        gates: disabledGates,
        blockingIssues: [],
      }),
    ).toEqual({ overriddenQualityToFail: false })

    const missingGates = { consistency: "pass" as const, anti_ai: "pass" as const, quality: "pass" as const }
    const missingIssues: string[] = []
    const missingRes = applyStyle07ImmersionAdjudication({
      bookRules: rules,
      style07Immersion: null,
      gates: missingGates,
      blockingIssues: missingIssues,
    })
    expect(missingRes.overriddenQualityToFail).toBe(true)
    expect(missingGates.quality).toBe("fail")
    expect(missingGates.consistency).toBe("pass")
    expect(missingIssues[0]).toContain("STYLE-07")

    const passGates = { consistency: "pass" as const, anti_ai: "pass" as const, quality: "pass" as const }
    expect(
      applyStyle07ImmersionAdjudication({
        bookRules: rules,
        style07Immersion: { emotionalArc: true, sensoryAnchor: true, readerQuestion: true },
        gates: passGates,
        blockingIssues: [],
      }),
    ).toEqual({ overriddenQualityToFail: false })

    const alreadyFailGates = { consistency: "pass" as const, anti_ai: "pass" as const, quality: "fail" as const }
    const existingIssues: string[] = []
    const alreadyFailRes = applyStyle07ImmersionAdjudication({
      bookRules: rules,
      style07Immersion: { emotionalArc: false, sensoryAnchor: true, readerQuestion: true },
      gates: alreadyFailGates,
      blockingIssues: existingIssues,
    })
    expect(alreadyFailRes.overriddenQualityToFail).toBe(false)
    expect(existingIssues).toHaveLength(1)
    // Duplicate message is not pushed twice
    applyStyle07ImmersionAdjudication({
      bookRules: rules,
      style07Immersion: { emotionalArc: false, sensoryAnchor: true, readerQuestion: true },
      gates: alreadyFailGates,
      blockingIssues: existingIssues,
    })
    expect(existingIssues).toHaveLength(1)
  })
})
