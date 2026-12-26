// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { adjudicateReviewWithBookRules } from "./draft-record-review-helpers"

describe("adjudicateReviewWithBookRules Wave A", () => {
  it("passes through untouched when bookRules is missing", () => {
    const res = adjudicateReviewWithBookRules({
      bookRules: null,
      rulesLoaded: false,
      gates: { consistency: "pass", anti_ai: "pass", quality: "warning" },
      overallScore: 7,
      dimensionScores: null,
      blockingIssues: [],
    })
    expect(res.adjudication.applied).toBe(false)
    expect(res.adjudication.rulesLoaded).toBe(false)
    expect(res.effectiveGates.quality).toBe("warning")
  })

  it("overrides quality to fail on missing overallScore, low overallScore, missing dimensions, low dimensionScore, and quality warning block", () => {
    const missingAll = adjudicateReviewWithBookRules({
      bookRules: {
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        minOverallScore: 8.5,
        minDimensionScore: 7.5,
        requireAllSixDimensions: true,
        blockReadyOnQualityWarning: true,
      },
      gates: { consistency: "pass", anti_ai: "pass", quality: "warning" },
      overallScore: null,
      dimensionScores: null,
      blockingIssues: [],
    })
    expect(missingAll.adjudication.applied).toBe(true)
    expect(missingAll.adjudication.overriddenQualityToFail).toBe(true)
    expect(missingAll.effectiveGates.quality).toBe("fail")
    expect(missingAll.effectiveBlockingIssues.length).toBe(3)

    const lowScores = adjudicateReviewWithBookRules({
      bookRules: {
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        minOverallScore: 8.5,
        minDimensionScore: 8.0,
      },
      gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
      overallScore: 7.2,
      dimensionScores: { thrill: 7.0, character: 8.5 },
      blockingIssues: [],
    })
    expect(lowScores.effectiveGates.quality).toBe("fail")
    expect(lowScores.adjudication.violations).toHaveLength(2)

    const missingDimOnly = adjudicateReviewWithBookRules({
      bookRules: {
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        minDimensionScore: 7.0,
      },
      gates: { consistency: "fail", anti_ai: "pass", quality: "fail" },
      overallScore: 9.0,
      dimensionScores: {},
      blockingIssues: ["[书规质量强裁决] 缺少 dimensionScores（书规要求单维 >= 7）"],
    })
    // 永不覆盖 P0 失败，且 already quality=fail 时不重复置 overriddenQualityToFail
    expect(missingDimOnly.effectiveGates.consistency).toBe("fail")
    expect(missingDimOnly.effectiveGates.quality).toBe("fail")
    expect(missingDimOnly.adjudication.overriddenQualityToFail).toBe(false)
    expect(missingDimOnly.effectiveBlockingIssues).toHaveLength(1)
  })

  it("Wave A Batch 4: covers passing overallScore, complete six dimensions, and empty dimensionScores with requireAllSixDimensions", () => {
    const allPass = adjudicateReviewWithBookRules({
      bookRules: {
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        minOverallScore: 8.0,
        minDimensionScore: 7.5,
        requireAllSixDimensions: true,
      },
      gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
      overallScore: 8.8,
      dimensionScores: {
        thrill: 8.5,
        consistency: 9.0,
        pacing: 8.5,
        character: 8.8,
        continuity: 9.0,
        pull: 8.6,
      },
      blockingIssues: [],
    })
    expect(allPass.adjudication.applied).toBe(true)
    expect(allPass.adjudication.violations).toEqual([])
    expect(allPass.effectiveGates.quality).toBe("pass")

    const emptyDimsWithRequireAll = adjudicateReviewWithBookRules({
      bookRules: {
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        minDimensionScore: 7.0,
        requireAllSixDimensions: true,
      },
      gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
      overallScore: 8.5,
      dimensionScores: {},
      blockingIssues: [],
    })
    expect(emptyDimsWithRequireAll.effectiveGates.quality).toBe("fail")
    expect(emptyDimsWithRequireAll.adjudication.violations).toHaveLength(1)
    expect(emptyDimsWithRequireAll.adjudication.violations[0]).toContain("缺少必需的六维评分")
  })
})
