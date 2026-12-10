// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { emptyDecisionGates } from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { SIX_REVIEW_DIMENSION_ORDER } from "@/lib/novel/review"
import {
  MAX_DRAFT_REVIEW_BLOCKING_ISSUE_CHARS,
  buildGateEntryFromInput,
  buildReviewWorkflowHint,
  mergeRecordedDimensionResults,
  normalizePartialDraftStatus,
  parseDraftRecordReviewInput,
  parseDraftReviewGates,
  parseDraftReviewScoresAndMeta,
  resolveNextAdoptionGateStatus,
  resolveRecordedOverallVerdict,
  toGateRunStatus,
  toQualityAutoArmGateRunStatus,
} from "./draft-record-review-helpers"

const VALID_SHA = "a".repeat(64)

const baseDraft: ChapterDraft = {
  id: "draft_cov_1",
  chapterName: "第1章",
  content: "正文内容。",
  createdAt: 1000,
  status: "draft",
}

describe("draft-record-review-helpers branch coverage", () => {
  it("maps gate run statuses and resolves overall verdict priority (P0 > P1 > P2)", () => {
    expect(toGateRunStatus("pass")).toBe("pass")
    expect(toGateRunStatus("fail")).toBe("fail")
    expect(toGateRunStatus("not_evaluated")).toBeUndefined()

    expect(toQualityAutoArmGateRunStatus("pass")).toBe("pass")
    expect(toQualityAutoArmGateRunStatus("warning")).toBe("pass")
    expect(toQualityAutoArmGateRunStatus("fail")).toBe("fail")
    expect(toQualityAutoArmGateRunStatus("not_evaluated")).toBeUndefined()

    expect(
      resolveRecordedOverallVerdict({ consistency: "fail", anti_ai: "fail", quality: "pass" }),
    ).toEqual({ overallVerdict: "fail", blockingGate: "consistency" })
    expect(
      resolveRecordedOverallVerdict({ consistency: "pass", anti_ai: "fail", quality: "pass" }),
    ).toEqual({ overallVerdict: "fail", blockingGate: "anti_ai" })
    expect(
      resolveRecordedOverallVerdict({ consistency: "pass", anti_ai: "pass", quality: "fail" }),
    ).toEqual({ overallVerdict: "fail", blockingGate: null })
    expect(
      resolveRecordedOverallVerdict({ consistency: "not_evaluated", anti_ai: "pass", quality: "pass" }),
    ).toEqual({ overallVerdict: "pending", blockingGate: null })
    expect(
      resolveRecordedOverallVerdict({ consistency: "pass", anti_ai: "pass", quality: "warning" }),
    ).toEqual({ overallVerdict: "warning", blockingGate: null })
    expect(
      resolveRecordedOverallVerdict({ consistency: "pass", anti_ai: "pass", quality: "not_evaluated" }),
    ).toEqual({ overallVerdict: "pending", blockingGate: null })
    expect(
      resolveRecordedOverallVerdict({ consistency: "pass", anti_ai: "pass", quality: "pass" }),
    ).toEqual({ overallVerdict: "pass", blockingGate: null })
  })

  it("buildGateEntryFromInput covers warning with non-empty repairSuggestions and mergeRecordedDimensionResults tiers", () => {
    const existing = emptyDecisionGates().quality
    const warned = buildGateEntryFromInput(
      existing,
      "warning",
      "2026-12-08T00:00:00Z",
      ["压缩结尾独白"],
    )
    expect(warned.status).toBe("passed")
    expect(warned.verdict).toBe("warning")
    expect(warned.repair_suggestions).toEqual(["压缩结尾独白"])

    const [d0, d1, d2, d3] = SIX_REVIEW_DIMENSION_ORDER
    const first = mergeRecordedDimensionResults(
      undefined,
      { [d0!]: 8.5, [d1!]: 8.0, [d2!]: 6.0, [d3!]: 4 },
      null,
    )
    expect(first[d0!]?.status).toBe("pass")
    expect(first[d1!]?.status).toBe("low")
    expect(first[d2!]?.status).toBe("medium")
    expect(first[d3!]?.status).toBe("error")

    // DEF-035: 更新已有维度分数时 status 必须同步重新派生（不再沿用旧 pass 状态）。
    const updated = mergeRecordedDimensionResults(first, { [d0!]: 3.0 }, "复检发现硬伤")
    expect(updated[d0!]?.score).toBe(3)
    expect(updated[d0!]?.status).toBe("error")
    expect(updated[d0!]?.summary).toBe("复检发现硬伤")
  })

  it("parses valid scores/meta and rejects invalid dimension key, blockingIssues, and callerProfile", () => {
    const dimKey = SIX_REVIEW_DIMENSION_ORDER[0]!
    const parsed = parseDraftRecordReviewInput(
      "/proj",
      {
        draftId: "draft_cov_1",
        expectedSha256: VALID_SHA,
        gates: { consistency: "pass", anti_ai: "pass", quality: "warning" },
        overallScore: 8.2,
        dimensionScores: { [dimKey]: 8.5 },
        summary: "  整体流畅  ",
        blockingIssues: ["  节奏略慢  "],
        reviewerRole: "  senior-reviewer  ",
        autoArmEnabled: false,
      },
      "full-legacy",
    )
    expect(parsed.overallScore).toBe(8.2)
    expect(parsed.summary).toBe("整体流畅")
    expect(parsed.blockingIssues).toEqual(["节奏略慢"])
    expect(parsed.reviewerRole).toBe("senior-reviewer")
    expect(parsed.autoArmEnabled).toBe(false)

    expect(parseDraftReviewGates({ consistency: "pass", anti_ai: "not_evaluated" }, "t").quality).toBe(
      "not_evaluated",
    )
    expect(() =>
      parseDraftReviewScoresAndMeta({ dimensionScores: { unknown_dim: 5 } }, "t"),
    ).toThrow("非法维度键")
    expect(() =>
      parseDraftReviewScoresAndMeta({ blockingIssues: ["   "] }, "t"),
    ).toThrow("blockingIssues[0]")
    expect(() =>
      parseDraftReviewScoresAndMeta(
        { blockingIssues: ["x".repeat(MAX_DRAFT_REVIEW_BLOCKING_ISSUE_CHARS + 1)] },
        "t",
      ),
    ).toThrow("blockingIssues[0]")
    expect(() =>
      parseDraftReviewScoresAndMeta({}, "draft.record_review", "writer-sub"),
    ).toThrow("REVIEWER_ROLE_FORBIDDEN")
    expect(
      parseDraftReviewScoresAndMeta({}, "draft.record_review", "reviewer").reviewerRole,
    ).toBe("reviewer")
  })

  it("handles partial draft normalization, adoption gate status, and workflow hints", () => {
    expect(normalizePartialDraftStatus(true, "ready")).toBe("pending")
    expect(normalizePartialDraftStatus(true, "pending")).toBe("pending")
    expect(normalizePartialDraftStatus(false, "ready")).toBe("ready")

    const partialDraft: ChapterDraft = { ...baseDraft, partial: true }
    expect(
      resolveNextAdoptionGateStatus(
        partialDraft,
        { consistency: "pass", anti_ai: "pass", quality: "pass" },
        "pass",
        1,
      ),
    ).toBe("partial")

    const hintPartialBlocked = buildReviewWorkflowHint(
      partialDraft,
      false,
      "partial",
      "consistency",
      { consistency: "fail", anti_ai: "pass", quality: "pass" },
      ["P0 机械门控覆写"],
      "updated_external_draft_state",
    )
    expect(hintPartialBlocked).toContain("partial=true")
    expect(hintPartialBlocked).toContain("consistency 门未通过")
    expect(hintPartialBlocked).toContain("P0 机械门控覆写")
    expect(hintPartialBlocked).toContain("external_draft_states")

    const hintPartialNoBlock = buildReviewWorkflowHint(
      partialDraft,
      false,
      "partial",
      null,
      { consistency: "pass", anti_ai: "pass", quality: "pass" },
      [],
      "updated_matching_draft",
    )
    expect(hintPartialNoBlock).toContain("补全完整章节正文后重新审阅")

    const hintQualityFail = buildReviewWorkflowHint(
      baseDraft,
      false,
      "quality_fail",
      null,
      { consistency: "pass", anti_ai: "pass", quality: "fail" },
      [],
      "updated_matching_draft",
    )
    expect(hintQualityFail).toContain("quality 门显式未通过")
  })
})
