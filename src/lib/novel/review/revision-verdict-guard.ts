/**
 * revision-verdict-guard.ts — P1 返修裁决退化守卫。
 *
 * 严格遵循门控优先级 `Consistency(P0) > Anti-AI(P1) > Quality(P2)`：
 *   - P0（Consistency / 解析失败 / 专名守恒破坏 / 元评论泄漏）任何退化立即否决；
 *   - P1（Anti-AI）仅当 P0 未净改善时，passed->failed 或 error 计数增加立即否决；
 *   - P2（Quality）豁免 `isNonBlockingQualityUpgrade`（纯题材 warning 阈值升级），
 *     仅当 quality 新增 error 且 P0/P1 均未改善时判定退化；P2 文学分提升绝不掩盖 P0/P1 退化。
 */

import {
  collectGateBlockingIssues,
  isNonBlockingQualityUpgrade,
  type DeepChapterDecisionGate,
  type DeepChapterDecisionGateKey,
  type DeepChapterDecisionGates,
} from "../chapter/deep-chapter-decision-gates"

export interface RevisionVerdictSnapshot {
  readonly gates: DeepChapterDecisionGates
  readonly blockingCount: number
  readonly properNounInvariant?: boolean
  readonly metaLeakDetected?: boolean
}

export interface RevisionVerdictGuardOptions {
  readonly afterParseFailed?: boolean
  readonly afterSemanticCompleted?: boolean
}

export interface RevisionVerdictGuardResult {
  readonly worsened: boolean
  readonly code: "revision_worsened_verdict" | null
  readonly violatedTier: "P0_consistency" | "P1_anti_ai" | "P2_quality" | null
  readonly reason: string
}

function countGateErrors(gate: DeepChapterDecisionGate): number {
  return gate.findings.filter((item) => item.severity === "error").length
}

/**
 * S1-C: 统计单门阻断项计数（含 `severity === "error"` 及 P0/P1 命中显式题材升级阈值的 warning）。
 * P2 `quality` 永不计入 warning 升级项，以守恒 `isNonBlockingQualityUpgrade` 非阻断语义。
 */
export function countGateBlockingIssues(
  gate: DeepChapterDecisionGate,
  gateKey: DeepChapterDecisionGateKey,
): number {
  return collectGateBlockingIssues(gate, gateKey).length
}

function worsenedResult(
  violatedTier: "P0_consistency" | "P1_anti_ai" | "P2_quality",
  reason: string,
): RevisionVerdictGuardResult {
  return {
    worsened: true,
    code: "revision_worsened_verdict",
    violatedTier,
    reason,
  }
}

/**
 * 对比返修前后门控裁决快照，检测是否出现违反 `P0 > P1 > P2` 的退化。
 */
export function evaluateRevisionVerdictGuard(
  before: RevisionVerdictSnapshot,
  after: RevisionVerdictSnapshot,
  options: RevisionVerdictGuardOptions = {},
): RevisionVerdictGuardResult {
  // ── P0: Consistency / 解析失败 / 专名不变性 / 元评论泄漏 ───────────────
  if (options.afterParseFailed === true) {
    return worsenedResult("P0_consistency", "返修后复审解析失败（afterParseFailed），拒绝自动放行并回退前版")
  }
  if (after.metaLeakDetected === true) {
    return worsenedResult("P0_consistency", "返修正文检测到元评论或系统标记泄漏（metaLeakDetected），触发 P0 回退")
  }
  if (after.properNounInvariant === false) {
    return worsenedResult("P0_consistency", "返修破坏专名守恒不变量（properNounInvariant=false），触发 P0 回退")
  }

  const beforeP0Errors = countGateErrors(before.gates.consistency)
  const afterP0Errors = countGateErrors(after.gates.consistency)
  const beforeP0Blocking = countGateBlockingIssues(before.gates.consistency, "consistency")
  const afterP0Blocking = countGateBlockingIssues(after.gates.consistency, "consistency")
  if (before.gates.consistency.status === "passed" && after.gates.consistency.status === "failed") {
    return worsenedResult("P0_consistency", "返修导致一致性门控由 passed 退化为 failed")
  }
  if (afterP0Errors > beforeP0Errors) {
    return worsenedResult(
      "P0_consistency",
      `返修导致一致性 error 计数增加（${beforeP0Errors} -> ${afterP0Errors}）`,
    )
  }
  if (afterP0Blocking > beforeP0Blocking) {
    return worsenedResult(
      "P0_consistency",
      `返修导致一致性阻断项计数增加（${beforeP0Blocking} -> ${afterP0Blocking}）`,
    )
  }

  const p0NetImproved =
    afterP0Errors < beforeP0Errors
    || afterP0Blocking < beforeP0Blocking
    || (before.gates.consistency.status === "failed" && after.gates.consistency.status === "passed")

  // ── P1: Anti-AI（仅在 P0 未净改善时拦截 P1 退化）────────────────────────
  const beforeP1Errors = countGateErrors(before.gates.anti_ai)
  const afterP1Errors = countGateErrors(after.gates.anti_ai)
  const beforeP1Blocking = countGateBlockingIssues(before.gates.anti_ai, "anti_ai")
  const afterP1Blocking = countGateBlockingIssues(after.gates.anti_ai, "anti_ai")
  const p1StatusRegressed =
    before.gates.anti_ai.status === "passed" && after.gates.anti_ai.status === "failed"
  const p1ErrorIncreased = afterP1Errors > beforeP1Errors
  const p1BlockingIncreased = afterP1Blocking > beforeP1Blocking
  if (!p0NetImproved && (p1StatusRegressed || p1ErrorIncreased || p1BlockingIncreased)) {
    return worsenedResult(
      "P1_anti_ai",
      p1StatusRegressed
        ? "返修导致 Anti-AI 门控由 passed 退化为 failed（且 P0 未净改善）"
        : p1ErrorIncreased
          ? `返修导致 Anti-AI error 计数增加（${beforeP1Errors} -> ${afterP1Errors}，且 P0 未净改善）`
          : `返修导致 Anti-AI 阻断项计数增加（${beforeP1Blocking} -> ${afterP1Blocking}，且 P0 未净改善）`,
    )
  }

  const p1NetImproved =
    afterP1Errors < beforeP1Errors
    || afterP1Blocking < beforeP1Blocking
    || (before.gates.anti_ai.status === "failed" && after.gates.anti_ai.status === "passed")

  // ── P2: Quality（豁免纯题材 warning 升级；仅新增 quality error 且 P0/P1 未改善时回退）
  if (!isNonBlockingQualityUpgrade(after.gates)) {
    const beforeP2Errors = countGateErrors(before.gates.quality)
    const afterP2Errors = countGateErrors(after.gates.quality)
    if (!p0NetImproved && !p1NetImproved && afterP2Errors > beforeP2Errors) {
      return worsenedResult(
        "P2_quality",
        `返修导致质量门控 error 计数增加（${beforeP2Errors} -> ${afterP2Errors}，且 P0/P1 均未改善）`,
      )
    }
  }

  return {
    worsened: false,
    code: null,
    violatedTier: null,
    reason: "返修未造成门控裁决退化",
  }
}
