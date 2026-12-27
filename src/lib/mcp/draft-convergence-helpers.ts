// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * draft-convergence-helpers.ts — Wave D 达标即停与轻微 P2 边际收益收敛判定（纯函数、零 I/O）。
 *
 * 治理目标：
 * 1. 当草稿已满足 0 P0 error、0 P1 error、书规最低分/STYLE-07 要求时，
 *    立即返回 `convergenceHint = "threshold_met_stop_polishing"` 与
 *    `recommendedAction = "finalize_ready"`，禁止因零星轻微 P2 继续触发多余冷盲审轮次。
 * 2. 当 P0/P1 已清零且连续多轮仅剩轻微 P2 微调、分数增量边际递减时，
 *    返回 `convergenceHint = "diminishing_returns_batch_once"`，
 *    建议合并单次收尾并停磨。
 */

import type { ExternalDraftReviewRoundEntry } from "@/lib/novel/control-plane"

export type DraftConvergenceHint =
  | "threshold_met_stop_polishing"
  | "diminishing_returns_batch_once"

export type DraftRecommendedAction =
  | "finalize_ready"
  | "batch_p2_polish_once_and_stop"
  | "fix_p0_or_p1_blockers"
  | "continue_polish"
  | "manual_decision_required"

const DIMINISHING_RETURNS_MIN_ROUNDS = 3
const DIMINISHING_RETURNS_MAX_DELTA = 0.15
const DIMINISHING_RETURNS_OSCILLATION_CAP = 0.1

export interface DraftConvergenceInput {
  partial?: boolean
  p0Passed: boolean
  p1Passed: boolean
  qualityGate: "pass" | "warning" | "fail" | "pending"
  overallScore: number | null
  minOverallScore?: number
  bookRulesViolationsCount?: number
  style07Passed?: boolean
  blockReadyOnQualityWarning?: boolean
  /** `workflow.next` 中草稿已由 `draft.record_review` 裁定为 `ready` 时为 true。 */
  readyStatusConfirmed?: boolean
  fuseBlocked?: boolean
  history?: readonly ExternalDraftReviewRoundEntry[]
}

export interface DraftConvergenceAssessment {
  convergenceHint: DraftConvergenceHint | null
  recommendedAction: DraftRecommendedAction
  thresholdMet: boolean
  stopColdBlindReview: boolean
  reason: string | null
  recentScoreDeltas: number[]
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function meetsQualityThreshold(input: DraftConvergenceInput): boolean {
  if (input.partial === true) return false
  if (!input.p0Passed || !input.p1Passed) return false
  if (input.qualityGate === "fail") return false
  if ((input.bookRulesViolationsCount ?? 0) > 0) return false
  if (input.style07Passed === false) return false
  if (input.blockReadyOnQualityWarning && input.qualityGate === "warning") return false
  if (input.readyStatusConfirmed === true) return true
  if (input.qualityGate === "pending") return false
  if (input.minOverallScore !== undefined) {
    return input.overallScore !== null && input.overallScore >= input.minOverallScore
  }
  return true
}

function detectDiminishingReturns(
  history: readonly ExternalDraftReviewRoundEntry[],
): { matched: boolean; deltas: number[] } {
  if (history.length < DIMINISHING_RETURNS_MIN_ROUNDS) {
    return { matched: false, deltas: [] }
  }
  const tail = history.slice(-DIMINISHING_RETURNS_MIN_ROUNDS)
  const scores: number[] = []
  for (const entry of tail) {
    if (entry.p0Passed !== true || entry.p1Passed === false) {
      return { matched: false, deltas: [] }
    }
    if (typeof entry.overallScore !== "number" || !Number.isFinite(entry.overallScore)) {
      return { matched: false, deltas: [] }
    }
    scores.push(entry.overallScore)
  }
  const d1 = round4(scores[1]! - scores[0]!)
  const d2 = round4(scores[2]! - scores[1]!)
  const deltas = [d1, d2]

  const smallShrinkingGains =
    d1 >= 0
    && d2 >= 0
    && d2 <= DIMINISHING_RETURNS_MAX_DELTA
    && (d1 <= DIMINISHING_RETURNS_MAX_DELTA || d2 < d1)
  const tinyOscillation =
    Math.abs(d1) <= DIMINISHING_RETURNS_OSCILLATION_CAP
    && Math.abs(d2) <= DIMINISHING_RETURNS_OSCILLATION_CAP
    && d2 <= d1

  return { matched: smallShrinkingGains || tinyOscillation, deltas }
}

/** 评估草稿当前是否应达标即停或合并单次收尾（纯函数、零 I/O）。 */
export function evaluateDraftConvergence(
  input: DraftConvergenceInput,
): DraftConvergenceAssessment {
  const history = input.history ?? []

  if (meetsQualityThreshold(input)) {
    return {
      convergenceHint: "threshold_met_stop_polishing",
      recommendedAction: "finalize_ready",
      thresholdMet: true,
      stopColdBlindReview: true,
      reason:
        "草稿已满足 0 P0/0 P1 错误及书规最低分/STYLE-07 要求，请立即定稿收尾（finalize_ready），禁止因零星轻微 P2 触发多余冷盲审轮次。",
      recentScoreDeltas: [],
    }
  }

  if (input.partial !== true && input.p0Passed && input.p1Passed) {
    const dr = detectDiminishingReturns(history)
    if (dr.matched) {
      return {
        convergenceHint: "diminishing_returns_batch_once",
        recommendedAction: "batch_p2_polish_once_and_stop",
        thresholdMet: false,
        stopColdBlindReview: true,
        reason: `P0/P1 已清零且连续 ${DIMINISHING_RETURNS_MIN_ROUNDS} 轮仅剩轻微 P2 微调、分数增量边际递减（Δ=${dr.deltas.join(", ")}），建议合并单次收尾并停止继续打磨。`,
        recentScoreDeltas: dr.deltas,
      }
    }
  }

  if (input.fuseBlocked) {
    return {
      convergenceHint: null,
      recommendedAction: "manual_decision_required",
      thresholdMet: false,
      stopColdBlindReview: true,
      reason: null,
      recentScoreDeltas: [],
    }
  }

  if (!input.p0Passed || !input.p1Passed) {
    return {
      convergenceHint: null,
      recommendedAction: "fix_p0_or_p1_blockers",
      thresholdMet: false,
      stopColdBlindReview: false,
      reason: null,
      recentScoreDeltas: [],
    }
  }

  return {
    convergenceHint: null,
    recommendedAction: "continue_polish",
    thresholdMet: false,
    stopColdBlindReview: false,
    reason: null,
    recentScoreDeltas: [],
  }
}

/** 将收敛提示安全拼接至 workflowHint（无收敛信号时原样返回）。 */
export function appendConvergenceHintToWorkflowHint(
  baseHint: string,
  assessment: DraftConvergenceAssessment,
): string {
  if (!assessment.convergenceHint || !assessment.reason) return baseHint
  return `${baseHint}【收敛提示:${assessment.convergenceHint} / ${assessment.recommendedAction}】${assessment.reason}`
}
