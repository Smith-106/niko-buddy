// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { emptyDecisionGates } from "@/lib/novel/chapter"
import type { NovelSessionStatus } from "@/lib/novel/control-plane"
import { createBaseStatus } from "@/lib/novel/kernel/novel-status-construction"
import { evaluateChapterConvergenceFromStatus, resolveChapterFuseEvaluation } from "./draft-fuse-helpers"

function makeStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  const base = createBaseStatus(
    { projectPath: "C:/book", conversationId: "c1", userRequest: "write" },
    "s1",
    "2026-12-01T00:00:00Z",
    "C:/book/.qm-drafts/d1.md",
  )
  return {
    ...base,
    decision_gates: emptyDecisionGates(),
    ...overrides,
  }
}

describe("resolveChapterFuseEvaluation", () => {
  it("uses loaded book rules, extension rounds, and review history", async () => {
    const status = makeStatus({
      external_draft_fuse_extensions: { "chapter:1": 5 },
      external_draft_review_history: {
        "chapter:1": [
          { round: 1, p0Passed: true, overallScore: 7.5, updatedAt: "2026-12-01T00:00:00Z" },
          { round: 2, p0Passed: true, overallScore: 8.0, updatedAt: "2026-12-01T00:01:00Z" },
          { round: 3, p0Passed: true, overallScore: 8.5, updatedAt: "2026-12-01T00:02:00Z" },
        ],
      },
    })
    const res = await resolveChapterFuseEvaluation({
      projectPath: "C:/book",
      targetKey: "chapter:1",
      currentRound: 6,
      status,
      loadBookRules: vi.fn(async () => ({
        loaded: true as const,
        path: "C:/book/.novel/book-rules.json",
        rules: {
          version: "1.0",
          prohibitions: [],
          allowedDeviations: [],
          maxRevisionRounds: 10,
          stagnationFuseWindow: 3,
        },
        raw: {},
      })),
    })
    expect(res.baseLimit).toBe(10)
    expect(res.extensionRounds).toBe(5)
    expect(res.effectiveLimit).toBe(15)
    expect(res.trajectory).toBe("progressive_polish")
    expect(res.tripped).toBe(false)
  })

  it("falls back to default HARD_FUSE_LIMIT when book rules missing, unloaded, or throw", async () => {
    const unloaded = await resolveChapterFuseEvaluation({
      projectPath: "C:/book",
      targetKey: "",
      currentRound: 5,
      status: null,
      loadBookRules: vi.fn(async () => ({
        loaded: false as const,
        path: "C:/book/.novel/book-rules.json",
        rules: { version: "1.0", prohibitions: [], allowedDeviations: [] },
        reason: "missing" as const,
      })),
    })
    expect(unloaded.baseLimit).toBe(5)
    expect(unloaded.extensionRounds).toBe(0)
    expect(unloaded.tripped).toBe(true)

    const loadedDefaults = await resolveChapterFuseEvaluation({
      projectPath: "C:/book",
      targetKey: "chapter:2",
      currentRound: 2,
      status: makeStatus(),
      loadBookRules: vi.fn(async () => ({
        loaded: true as const,
        path: "C:/book/.novel/book-rules.json",
        rules: { version: "1.0", prohibitions: [], allowedDeviations: [] },
        raw: {},
      })),
    })
    expect(loadedDefaults.baseLimit).toBe(5)
    expect(loadedDefaults.tripped).toBe(false)

    const thrown = await resolveChapterFuseEvaluation({
      projectPath: "C:/book",
      targetKey: "chapter:3",
      currentRound: 4,
      status: makeStatus(),
      loadBookRules: vi.fn(async () => {
        throw new Error("disk error")
      }),
    })
    expect(thrown.baseLimit).toBe(5)
    expect(thrown.tripped).toBe(false)
  })

  it("evaluateChapterConvergenceFromStatus derives latest score from review history and detects diminishing returns", () => {
    const status = makeStatus({
      external_draft_review_history: {
        "chapter:1": [
          { round: 1, p0Passed: true, p1Passed: true, overallScore: 8.5, updatedAt: "2026-12-27T00:00:00Z" },
          { round: 2, p0Passed: true, p1Passed: true, overallScore: 8.6, updatedAt: "2026-12-27T00:01:00Z" },
          { round: 3, p0Passed: true, p1Passed: true, overallScore: 8.65, updatedAt: "2026-12-27T00:02:00Z" },
        ],
      },
    })
    const assessment = evaluateChapterConvergenceFromStatus({
      status,
      targetKey: "chapter:1",
      p0Passed: true,
      p1Passed: true,
      qualityGate: "fail",
      minOverallScore: 9.0,
    })
    expect(assessment.convergenceHint).toBe("diminishing_returns_batch_once")
    expect(assessment.recommendedAction).toBe("batch_p2_polish_once_and_stop")

    const noTarget = evaluateChapterConvergenceFromStatus({
      status: makeStatus(),
      p0Passed: true,
      p1Passed: true,
      qualityGate: "pending",
    })
    expect(noTarget.recommendedAction).toBe("continue_polish")

    const scorelessHistory = evaluateChapterConvergenceFromStatus({
      status: makeStatus({
        external_draft_review_history: {
          "chapter:2": [
            { round: 1, p0Passed: true, p1Passed: true, updatedAt: "2026-12-27T00:00:00Z" },
          ],
        },
      }),
      targetKey: "chapter:2",
      p0Passed: true,
      p1Passed: true,
      qualityGate: "warning",
      minOverallScore: 8.5,
    })
    expect(scorelessHistory.recommendedAction).toBe("continue_polish")

    const explicitScore = evaluateChapterConvergenceFromStatus({
      status: makeStatus(),
      targetKey: "chapter:3",
      p0Passed: true,
      p1Passed: true,
      qualityGate: "pass",
      overallScore: 9.2,
      minOverallScore: 8.5,
    })
    expect(explicitScore.convergenceHint).toBe("threshold_met_stop_polishing")
  })
})
