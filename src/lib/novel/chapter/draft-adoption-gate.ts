// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 草稿采纳门控裁决纯函数叶模块（零运行时引擎依赖）。
 *
 * 从 deep-chapter-decision-gates.ts 抽出，切断 novel-session-status-validation.ts
 * 经由 review-adapter 反向牵连 canon-dual-write 枢纽的静态依赖边（#204.9）。
 */
import type { DraftGateStatus } from "../lifecycle-types"
import type { DeepChapterDecisionGates, SixDimStatus } from "./deep-chapter-decision-gates"

/**
 * N-4: 守恒 Consistency(P0) > Anti-AI(P1) > Quality(P2) 优先级。
 * 仅当 P0 与 P1 均已通过（passed）、Quality 门因题材 warning 阈值升级为 failed
 * 且不含任何 severity === "error" 阻断项时，判定为非阻断质量升级（不死锁草稿采纳，
 * 且 Stage 5.7 / Stage 7.6 复核亦按同源语义豁免，避免误回滚抛光/去AI味成果）。
 */
export function isNonBlockingQualityUpgrade(gates: DeepChapterDecisionGates): boolean {
  return (
    gates.consistency.status === "passed"
    && gates.anti_ai.status === "passed"
    && gates.quality.status === "failed"
    && !gates.quality.findings.some((item) => item.severity === "error")
  )
}

function isQualityOnlyFailure(gates: DeepChapterDecisionGates): boolean {
  return (
    gates.consistency.status === "passed"
    && gates.anti_ai.status === "passed"
    && gates.quality.status === "failed"
  )
}

function isBlockedByDecisionGates(
  gates: DeepChapterDecisionGates,
  strictQualityBlocking: boolean,
  qualityFailExempt: boolean,
): boolean {
  if (gates.consistency.status === "failed" || gates.anti_ai.status === "failed") {
    return true
  }
  const hasStrictQualityError =
    strictQualityBlocking
    && gates.quality.status === "failed"
    && gates.quality.findings.some((item) => item.severity === "error")
  if (hasStrictQualityError) return true
  return gates.overall === "fail" && !qualityFailExempt
}

function isHealthyForAutoAdoption(
  gates: DeepChapterDecisionGates,
  evidence: {
    reviewed: boolean
    sixDimStatus?: SixDimStatus
    sixDimCoreFailed?: boolean
  },
  qualityFailExempt: boolean,
): boolean {
  const effectiveSixDimStatus = evidence.sixDimStatus ?? gates.six_dim_status
  const effectiveSixDimCoreFailed = evidence.sixDimCoreFailed === true || gates.six_dim_core_failed === true
  if (effectiveSixDimStatus === "failed" || effectiveSixDimCoreFailed) {
    return false
  }
  const consistencyReadable =
    gates.consistency.status === "passed"
    && (gates.consistency.verdict === "pass" || gates.consistency.verdict === "warning")
  const overallReadable =
    gates.overall === "pass" || gates.overall === "warning" || qualityFailExempt
  return evidence.reviewed && consistencyReadable && overallReadable
}

/**
 * 草稿采纳门控裁决（守恒 Consistency(P0) > Anti-AI(P1) > Quality(P2) 与 rule-stack.ts P2 非短路口径）：
 * - P0 (`consistency`) 或 P1 (`anti_ai`) 失败 → 恒返回 `"blocked"`（绝不被 Quality 覆盖）；
 * - P2 (`quality`) 默认仅作建议/告警提示，**不阻断草稿采纳**（包括题材 warning 升级与普通 quality error）；
 * - 仅当调用方显式开启 `evidence.strictQualityBlocking === true` 策略时，P2 `quality` 门内真实 `error`
 *   才会阻断草稿采纳返回 `"blocked"`。
 */
export function decideDraftAdoptionGate(
  gates: DeepChapterDecisionGates,
  evidence: {
    reviewed: boolean
    manualReviewRequired?: boolean
    partial?: boolean
    sixDimStatus?: SixDimStatus
    sixDimCoreFailed?: boolean
    /** 显式严格质量拦截策略开关（默认 false：P2 Quality 仅建议/告警，不阻断草稿采纳）。 */
    strictQualityBlocking?: boolean
  },
): DraftGateStatus {
  if (evidence.partial) return "partial"
  if (evidence.manualReviewRequired || gates.overall === "manual_review") return "manual_review"
  const strictQualityBlocking = evidence.strictQualityBlocking === true
  const qualityFailExempt =
    isNonBlockingQualityUpgrade(gates)
    || (!strictQualityBlocking && isQualityOnlyFailure(gates))
  if (isBlockedByDecisionGates(gates, strictQualityBlocking, qualityFailExempt)) {
    return "blocked"
  }
  // DEF-032: 6-dim 审查完全失败或核心一致性/连续性维度 executionFailed 时，禁止返回 "passed" 自动采纳。
  return isHealthyForAutoAdoption(gates, evidence, qualityFailExempt) ? "passed" : "unassessed"
}
