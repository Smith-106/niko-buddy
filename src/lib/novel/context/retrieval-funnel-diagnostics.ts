// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * retrieval-funnel-diagnostics.ts — W1-6 检索漏斗首失归因与精确双侧 McNemar 显著性守卫（零 LLM）。
 *
 * 职责：
 *  1. `diagnoseFirstEvidenceLoss(goldSet, stages)`：
 *     - 严格校验漏斗单调子集约束（后一阶段 `keptIds` 不得凭空出现前一阶段不存在的 ID）；
 *     - 对每个 `goldId` 定位其首次消失阶段（`not_retrieved | dedup | filter | rerank | budget | retained`）；
 *  2. `mcnemarExactPValue(b, c)`：
 *     - 纯 TS 精确双侧二项分布 McNemar 检验（对数阶乘实现，零溢出，适用于 CI 检索防退化门禁）。
 */

export interface RetrievalFunnelStageSnapshot {
  readonly stage: string
  readonly keptIds: readonly string[]
  readonly droppedCount: number
}

export type EvidenceLossStage =
  | "not_retrieved"
  | "dedup"
  | "filter"
  | "rerank"
  | "budget"
  | "retained"

export interface GoldEvidenceLossItem {
  readonly goldId: string
  readonly stage: EvidenceLossStage
  readonly rawStage?: string
}

export interface FunnelMonotonicViolation {
  readonly stage: string
  readonly previousStage: string
  readonly unexpectedIds: readonly string[]
}

export interface FirstEvidenceLossReport {
  readonly totalGold: number
  readonly retainedCount: number
  readonly lostCount: number
  readonly byStage: Readonly<Record<EvidenceLossStage, number>>
  readonly items: readonly GoldEvidenceLossItem[]
  readonly monotonicValid: boolean
  readonly monotonicViolations: readonly FunnelMonotonicViolation[]
}

function normalizeLossStage(rawStage: string): Exclude<EvidenceLossStage, "not_retrieved" | "retained"> {
  const s = rawStage.trim().toLowerCase()
  if (s.includes("dedup")) return "dedup"
  if (s.includes("filter") || s.includes("trust") || s.includes("taint") || s.includes("pov") || s.includes("bitemporal")) {
    return "filter"
  }
  if (s.includes("rerank") || s.includes("rank") || s.includes("score")) return "rerank"
  return "budget"
}

function validateFunnelMonotonicity(
  stages: readonly RetrievalFunnelStageSnapshot[],
): FunnelMonotonicViolation[] {
  const violations: FunnelMonotonicViolation[] = []
  let prevSet: Set<string> | null = null
  let prevName = ""
  for (const st of stages) {
    const curSet = new Set(st.keptIds)
    if (prevSet !== null) {
      const unexpected: string[] = []
      for (const id of curSet) {
        if (!prevSet.has(id)) unexpected.push(id)
      }
      if (unexpected.length > 0) {
        violations.push({
          stage: st.stage,
          previousStage: prevName,
          unexpectedIds: unexpected.sort(),
        })
      }
    }
    prevSet = curSet
    prevName = st.stage
  }
  return violations
}

/**
 * 检索漏斗首失归因：校验各阶段 `keptIds` 单调递减子集不变量，并归因每个 `goldId` 的首次丢失阶段。
 */
export function diagnoseFirstEvidenceLoss(
  goldSet: Iterable<string>,
  stages: readonly RetrievalFunnelStageSnapshot[],
): FirstEvidenceLossReport {
  const uniqueGold = [...new Set([...goldSet].map((id) => id.trim()).filter(Boolean))]
  const byStage: Record<EvidenceLossStage, number> = {
    not_retrieved: 0,
    dedup: 0,
    filter: 0,
    rerank: 0,
    budget: 0,
    retained: 0,
  }
  const monotonicViolations = validateFunnelMonotonicity(stages)
  const stageSets = stages.map((st) => ({ stage: st.stage, ids: new Set(st.keptIds) }))
  const items: GoldEvidenceLossItem[] = []

  for (const goldId of uniqueGold) {
    if (stageSets.length === 0 || !stageSets[0]!.ids.has(goldId)) {
      byStage.not_retrieved += 1
      items.push({ goldId, stage: "not_retrieved" })
      continue
    }
    let lostAt: { stage: Exclude<EvidenceLossStage, "not_retrieved" | "retained">; rawStage: string } | null = null
    for (let i = 1; i < stageSets.length; i += 1) {
      if (!stageSets[i]!.ids.has(goldId)) {
        lostAt = {
          stage: normalizeLossStage(stageSets[i]!.stage),
          rawStage: stageSets[i]!.stage,
        }
        break
      }
    }
    if (lostAt) {
      byStage[lostAt.stage] += 1
      items.push({ goldId, stage: lostAt.stage, rawStage: lostAt.rawStage })
    } else {
      byStage.retained += 1
      items.push({ goldId, stage: "retained" })
    }
  }

  return {
    totalGold: uniqueGold.length,
    retainedCount: byStage.retained,
    lostCount: uniqueGold.length - byStage.retained,
    byStage,
    items,
    monotonicValid: monotonicViolations.length === 0,
    monotonicViolations,
  }
}

function logChoose(n: number, k: number): number {
  if (k === 0 || k === n) return 0
  // 使用对数前缀和避免大 n 阶乘溢出
  let res = 0
  const m = Math.min(k, n - k)
  for (let i = 1; i <= m; i += 1) {
    res += Math.log(n - m + i) - Math.log(i)
  }
  return res
}

/**
 * 精确双侧 McNemar 检验 p-value：
 * - `b`：方案 A 命中且基线未命中的样本数；
 * - `c`：基线命中且方案 A 未命中的样本数；
 * - 在零假设 `P(b) = P(c) = 0.5` 下计算精确双侧二项尾概率 `min(1, 2 * sum_{k=0}^{min(b,c)} C(n,k) * 0.5^n)`。
 */
export function mcnemarExactPValue(b: number, c: number): number {
  const safeB = Number.isFinite(b) && b > 0 ? Math.floor(b) : 0
  const safeC = Number.isFinite(c) && c > 0 ? Math.floor(c) : 0
  const n = safeB + safeC
  if (n === 0) return 1
  const kMax = Math.min(safeB, safeC)
  if (kMax * 2 === n) return 1
  const logHalfN = -n * Math.LN2
  // 先求最大项的对数用于 log-sum-exp 保证数值稳定
  const terms: number[] = []
  let maxLog = Number.NEGATIVE_INFINITY
  for (let k = 0; k <= kMax; k += 1) {
    const logP = logChoose(n, k) + logHalfN
    terms.push(logP)
    if (logP > maxLog) maxLog = logP
  }
  let scaledSum = 0
  for (const lp of terms) {
    scaledSum += Math.exp(lp - maxLog)
  }
  const oneSided = Math.exp(maxLog + Math.log(scaledSum))
  return Math.min(1, Math.max(0, 2 * oneSided))
}
