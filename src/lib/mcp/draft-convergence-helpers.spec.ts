// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  appendConvergenceHintToWorkflowHint,
  evaluateDraftConvergence,
} from "./draft-convergence-helpers"

describe("draft-convergence-helpers", () => {
  it("triggers threshold_met_stop_polishing and finalize_ready when P0/P1 pass and book rules are satisfied", () => {
    const passRes = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: true,
      qualityGate: "pass",
      overallScore: 8.8,
      minOverallScore: 8.5,
      bookRulesViolationsCount: 0,
      style07Passed: true,
    })
    expect(passRes.convergenceHint).toBe("threshold_met_stop_polishing")
    expect(passRes.recommendedAction).toBe("finalize_ready")
    expect(passRes.thresholdMet).toBe(true)
    expect(passRes.stopColdBlindReview).toBe(true)
    expect(appendConvergenceHintToWorkflowHint("base", passRes)).toContain("threshold_met_stop_polishing")

    // 轻微 P2 quality=warning 且未开启 blockReadyOnQualityWarning，总分与 STYLE-07 达标同样应达标即停
    const warnRes = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: true,
      qualityGate: "warning",
      overallScore: 8.6,
      minOverallScore: 8.5,
      bookRulesViolationsCount: 0,
      style07Passed: true,
      blockReadyOnQualityWarning: false,
    })
    expect(warnRes.convergenceHint).toBe("threshold_met_stop_polishing")
    expect(warnRes.recommendedAction).toBe("finalize_ready")

    // 未配置 minOverallScore 时，pass 门控直接达标即停
    const noMinRes = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: true,
      qualityGate: "pass",
      overallScore: null,
      bookRulesViolationsCount: 0,
      style07Passed: true,
    })
    expect(noMinRes.convergenceHint).toBe("threshold_met_stop_polishing")
    expect(noMinRes.thresholdMet).toBe(true)
  })

  it("does not trigger threshold_met when partial, score below min, STYLE-07 fails, or strict warning enabled", () => {
    expect(
      evaluateDraftConvergence({
        partial: true,
        p0Passed: true,
        p1Passed: true,
        qualityGate: "pass",
        overallScore: 9.2,
        minOverallScore: 8.5,
      }).convergenceHint,
    ).toBeNull()

    expect(
      evaluateDraftConvergence({
        p0Passed: true,
        p1Passed: true,
        qualityGate: "warning",
        overallScore: 8.2,
        minOverallScore: 8.5,
      }).recommendedAction,
    ).toBe("continue_polish")

    expect(
      evaluateDraftConvergence({
        p0Passed: true,
        p1Passed: true,
        qualityGate: "pass",
        overallScore: 9.0,
        minOverallScore: 8.5,
        style07Passed: false,
      }).convergenceHint,
    ).toBeNull()

    expect(
      evaluateDraftConvergence({
        p0Passed: true,
        p1Passed: true,
        qualityGate: "warning",
        overallScore: 9.0,
        minOverallScore: 8.5,
        blockReadyOnQualityWarning: true,
      }).convergenceHint,
    ).toBeNull()

    expect(
      evaluateDraftConvergence({
        p0Passed: true,
        p1Passed: true,
        qualityGate: "pending",
        overallScore: null,
        readyStatusConfirmed: false,
      }).convergenceHint,
    ).toBeNull()

    // readyStatusConfirmed=true 用于 workflow.next 场景
    expect(
      evaluateDraftConvergence({
        p0Passed: true,
        p1Passed: true,
        qualityGate: "pending",
        overallScore: null,
        readyStatusConfirmed: true,
      }).convergenceHint,
    ).toBe("threshold_met_stop_polishing")
  })

  it("detects diminishing_returns_batch_once across consecutive P2-only rounds with tiny score gains", () => {
    const dr = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: true,
      qualityGate: "fail",
      overallScore: 8.65,
      minOverallScore: 9.0,
      history: [
        { round: 1, p0Passed: true, p1Passed: true, overallScore: 8.5, updatedAt: "2026-12-27T00:00:00Z" },
        { round: 2, p0Passed: true, p1Passed: true, overallScore: 8.6, updatedAt: "2026-12-27T00:01:00Z" },
        { round: 3, p0Passed: true, p1Passed: true, overallScore: 8.65, updatedAt: "2026-12-27T00:02:00Z" },
      ],
    })
    expect(dr.convergenceHint).toBe("diminishing_returns_batch_once")
    expect(dr.recommendedAction).toBe("batch_p2_polish_once_and_stop")
    expect(dr.recentScoreDeltas).toEqual([0.1, 0.05])
    expect(dr.stopColdBlindReview).toBe(true)

    // 微小震荡收敛同样触发
    const osc = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: true,
      qualityGate: "fail",
      overallScore: 8.55,
      minOverallScore: 9.0,
      history: [
        { round: 1, p0Passed: true, p1Passed: true, overallScore: 8.5, updatedAt: "2026-12-27T00:00:00Z" },
        { round: 2, p0Passed: true, p1Passed: true, overallScore: 8.58, updatedAt: "2026-12-27T00:01:00Z" },
        { round: 3, p0Passed: true, p1Passed: true, overallScore: 8.55, updatedAt: "2026-12-27T00:02:00Z" },
      ],
    })
    expect(osc.convergenceHint).toBe("diminishing_returns_batch_once")

    // 显著上升不触发
    const climbing = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: true,
      qualityGate: "fail",
      overallScore: 8.9,
      minOverallScore: 9.0,
      history: [
        { round: 1, p0Passed: true, p1Passed: true, overallScore: 8.0, updatedAt: "2026-12-27T00:00:00Z" },
        { round: 2, p0Passed: true, p1Passed: true, overallScore: 8.5, updatedAt: "2026-12-27T00:01:00Z" },
        { round: 3, p0Passed: true, p1Passed: true, overallScore: 8.9, updatedAt: "2026-12-27T00:02:00Z" },
      ],
    })
    expect(climbing.convergenceHint).toBeNull()

    // P0/P1 未清零或历史不足 3 轮不触发
    const p1Failed = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: false,
      qualityGate: "fail",
      overallScore: 8.65,
      history: [
        { round: 1, p0Passed: true, p1Passed: true, overallScore: 8.5, updatedAt: "2026-12-27T00:00:00Z" },
        { round: 2, p0Passed: true, p1Passed: true, overallScore: 8.6, updatedAt: "2026-12-27T00:01:00Z" },
        { round: 3, p0Passed: true, p1Passed: false, overallScore: 8.65, updatedAt: "2026-12-27T00:02:00Z" },
      ],
    })
    expect(p1Failed.convergenceHint).toBeNull()
    expect(p1Failed.recommendedAction).toBe("fix_p0_or_p1_blockers")

    const fuseBlocked = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: true,
      qualityGate: "fail",
      overallScore: 8.0,
      minOverallScore: 9.0,
      fuseBlocked: true,
      history: [
        { round: 1, p0Passed: true, overallScore: 8.0, updatedAt: "2026-12-27T00:00:00Z" },
      ],
    })
    expect(fuseBlocked.recommendedAction).toBe("manual_decision_required")
    expect(appendConvergenceHintToWorkflowHint("base", fuseBlocked)).toBe("base")

    const missingScore = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: true,
      qualityGate: "fail",
      overallScore: null,
      minOverallScore: 9.0,
      history: [
        { round: 1, p0Passed: true, p1Passed: true, updatedAt: "2026-12-27T00:00:00Z" },
        { round: 2, p0Passed: true, p1Passed: true, overallScore: 8.6, updatedAt: "2026-12-27T00:01:00Z" },
        { round: 3, p0Passed: true, p1Passed: true, overallScore: 8.65, updatedAt: "2026-12-27T00:02:00Z" },
      ],
    })
    expect(missingScore.convergenceHint).toBeNull()

    const p0FalseInHistory = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: true,
      qualityGate: "fail",
      overallScore: 8.65,
      minOverallScore: 9.0,
      history: [
        { round: 1, p0Passed: false, p1Passed: true, overallScore: 8.5, updatedAt: "2026-12-27T00:00:00Z" },
        { round: 2, p0Passed: true, p1Passed: true, overallScore: 8.6, updatedAt: "2026-12-27T00:01:00Z" },
        { round: 3, p0Passed: true, p1Passed: true, overallScore: 8.65, updatedAt: "2026-12-27T00:02:00Z" },
      ],
    })
    expect(p0FalseInHistory.convergenceHint).toBeNull()

    const shrinkingFromLargerGain = evaluateDraftConvergence({
      p0Passed: true,
      p1Passed: true,
      qualityGate: "fail",
      overallScore: 8.75,
      minOverallScore: 9.0,
      history: [
        { round: 1, p0Passed: true, p1Passed: true, overallScore: 8.4, updatedAt: "2026-12-27T00:00:00Z" },
        { round: 2, p0Passed: true, p1Passed: true, overallScore: 8.65, updatedAt: "2026-12-27T00:01:00Z" },
        { round: 3, p0Passed: true, p1Passed: true, overallScore: 8.75, updatedAt: "2026-12-27T00:02:00Z" },
      ],
    })
    expect(shrinkingFromLargerGain.convergenceHint).toBe("diminishing_returns_batch_once")
  })
})
