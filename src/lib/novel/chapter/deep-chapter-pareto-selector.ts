// SPDX-License-Identifier: MIT
// 五维帕累托非支配择优与返修轨迹守卫：复用 A 方 mechanical-slop-core / style-drift-guard，
// 实现 NSGA-II 分层拥挤距离排序、轨迹平台期/震荡/退化识别、阻塞数上升回滚与原子快照恢复。

import { hasSevereProperNounViolation, slopScore, verifyProperNounInvariance } from "../de-ai/mechanical-slop-core"
import { checkChapterStyleDrift } from "../de-ai/style-drift-guard"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import type { NovelReviewResult } from "../review/review-adapter"
import type { DeepChapterDecisionGates } from "./deep-chapter-decision-gates"

export interface ParetoObjectiveVector {
  readonly consistency: number
  readonly antiAi: number
  readonly styleFidelity: number
  readonly properNounIntegrity: number
  readonly narrativeTension: number
}

export interface ParetoObjectiveWeights {
  readonly consistency: number
  readonly antiAi: number
  readonly styleFidelity: number
  readonly properNounIntegrity: number
  readonly narrativeTension: number
}

export interface ChapterCandidateInput {
  readonly id: string
  readonly label: string
  readonly content: string
  readonly blockingIssuesCount: number
  readonly warningIssuesCount: number
}

export interface RankedParetoCandidate<T = ChapterCandidateInput> {
  readonly id: string
  readonly payload: T
  readonly objectives: ParetoObjectiveVector
  readonly hardConstraintsPassed: boolean
  readonly paretoRank: number
  readonly crowdingDistance: number
  readonly scalarizedScore: number
}

export interface RevisionTrajectoryPoint {
  readonly round: number
  readonly blockingCount: number
  readonly warningCount: number
  readonly slopPenalty: number
}

export interface ParetoCandidateSnapshot {
  readonly id: string
  readonly label: string
  readonly round: number
  readonly content: string
  readonly revised: boolean
  readonly reviewResults: NovelReviewResult[]
  readonly decisionGates: DeepChapterDecisionGates
  readonly dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | undefined
  readonly semanticallyReviewedContent: string | undefined
  readonly blockingCount: number
  readonly warningCount: number
  readonly slopPenalty: number
}

export interface ParetoRepairTracker {
  readonly candidates: ChapterCandidateInput[]
  readonly snapshots: Map<string, ParetoCandidateSnapshot>
  readonly trajectory: RevisionTrajectoryPoint[]
}

export interface TrajectoryEvaluation {
  readonly status: "continue" | "plateau" | "oscillation" | "regression"
  readonly stopRecommended: boolean
  readonly reason?: string
}

const DEFAULT_OBJECTIVE_WEIGHTS: Readonly<ParetoObjectiveWeights> = Object.freeze({
  consistency: 0.34,
  antiAi: 0.24,
  styleFidelity: 0.16,
  properNounIntegrity: 0.16,
  narrativeTension: 0.1,
})

const OBJECTIVE_KEYS: ReadonlyArray<keyof ParetoObjectiveVector> = [
  "consistency",
  "antiAi",
  "styleFidelity",
  "properNounIntegrity",
  "narrativeTension",
]

const TENSION_VERBS_RE = /(?:骤然|猛地|逼近|反手|震碎|对峙|冷声|质问|翻脸|变故|危机|杀意|陷阱|僵持)/gu

function dominates(a: ParetoObjectiveVector, b: ParetoObjectiveVector): boolean {
  let strictlyBetter = false
  for (const key of OBJECTIVE_KEYS) {
    if (a[key] < b[key]) return false
    if (a[key] > b[key]) strictlyBetter = true
  }
  return strictlyBetter
}

function scalarizeObjectives(
  vec: ParetoObjectiveVector,
  weights: ParetoObjectiveWeights = DEFAULT_OBJECTIVE_WEIGHTS,
): number {
  const totalWeight =
    weights.consistency +
    weights.antiAi +
    weights.styleFidelity +
    weights.properNounIntegrity +
    weights.narrativeTension
  const norm = totalWeight > 0 ? totalWeight : 1
  const score =
    (vec.consistency * weights.consistency +
      vec.antiAi * weights.antiAi +
      vec.styleFidelity * weights.styleFidelity +
      vec.properNounIntegrity * weights.properNounIntegrity +
      vec.narrativeTension * weights.narrativeTension) / norm
  return Number(score.toFixed(3))
}

function assignCrowdingDistances<T>(
  front: readonly { id: string; payload: T; objectives: ParetoObjectiveVector; hardConstraintsPassed: boolean }[],
): Map<string, number> {
  const distances = new Map<string, number>()
  for (const item of front) distances.set(item.id, 0)
  if (front.length <= 2) {
    for (const item of front) distances.set(item.id, Number.POSITIVE_INFINITY)
    return distances
  }
  for (const key of OBJECTIVE_KEYS) {
    const sorted = [...front].sort((a, b) => a.objectives[key] - b.objectives[key])
    distances.set(sorted[0].id, Number.POSITIVE_INFINITY)
    distances.set(sorted[sorted.length - 1].id, Number.POSITIVE_INFINITY)
    const span = sorted[sorted.length - 1].objectives[key] - sorted[0].objectives[key]
    if (span <= 0) continue
    for (let i = 1; i < sorted.length - 1; i += 1) {
      const prevDist = distances.get(sorted[i].id) ?? 0
      if (!Number.isFinite(prevDist)) continue
      const step = (sorted[i + 1].objectives[key] - sorted[i - 1].objectives[key]) / span
      distances.set(sorted[i].id, prevDist + step)
    }
  }
  return distances
}

function sortPoolByPareto<T>(
  pool: readonly { id: string; payload: T; objectives: ParetoObjectiveVector; hardConstraintsPassed: boolean }[],
  rankOffset: number,
  weights: ParetoObjectiveWeights,
): { ranked: RankedParetoCandidate<T>[]; nextRank: number } {
  const remaining = [...pool]
  const ranked: RankedParetoCandidate<T>[] = []
  let currentRank = rankOffset

  while (remaining.length > 0) {
    const front = remaining.filter(
      (cand) => !remaining.some((other) => other.id !== cand.id && dominates(other.objectives, cand.objectives)),
    )
    const crowding = assignCrowdingDistances(front)
    const frontRanked = front
      .map<RankedParetoCandidate<T>>((item) => ({
        ...item,
        paretoRank: currentRank,
        crowdingDistance: crowding.get(item.id) ?? 0,
        scalarizedScore: scalarizeObjectives(item.objectives, weights),
      }))
      .sort((a, b) => (
        b.scalarizedScore !== a.scalarizedScore
          ? b.scalarizedScore - a.scalarizedScore
          : b.crowdingDistance - a.crowdingDistance
      ))
    ranked.push(...frontRanked)
    const frontIds = new Set(front.map((item) => item.id))
    for (let i = remaining.length - 1; i >= 0; i -= 1) {
      if (frontIds.has(remaining[i].id)) remaining.splice(i, 1)
    }
    currentRank += 1
  }
  return { ranked, nextRank: currentRank }
}

function estimateNarrativeTensionScore(content: string): number {
  const clean = content.trim()
  if (!clean) return 0
  let hits = 0
  TENSION_VERBS_RE.lastIndex = 0
  while (TENSION_VERBS_RE.exec(clean) !== null) hits += 1
  const exclamAndQuestion = (clean.match(/[！？!?]/g) ?? []).length
  const perK = (hits * 1.4 + exclamAndQuestion * 0.6) * (1000 / Math.max(200, clean.length))
  return Number(Math.max(20, Math.min(100, 45 + perK * 5.5)).toFixed(2))
}

function buildObjectiveVector(
  candidate: ChapterCandidateInput,
  baselineText: string,
  protectedNouns: readonly string[],
): { objectives: ParetoObjectiveVector; hardPassed: boolean } {
  const slop = slopScore(candidate.content)
  const driftReport = baselineText.trim().length > 0
    ? checkChapterStyleDrift(baselineText, candidate.content)
    : null
  const nounInv = protectedNouns.length > 0 && baselineText.trim().length > 0
    ? verifyProperNounInvariance(baselineText, candidate.content, protectedNouns)
    : { invariant: true, preserved: [] as string[], dropped: [] as string[], altered: [] as string[], addedUnknown: [] as string[], summary: "" }
  const completeDroppedCount = (nounInv.dropped ?? []).filter((d) => !/\(\d+->\d+\)$/.test(d)).length
  const severeBrokenNouns = completeDroppedCount + (nounInv.altered?.length ?? 0)
  const softDropPenalty = ((nounInv.dropped?.length ?? 0) - completeDroppedCount) * 8

  const consistency = Math.max(0, 100 - candidate.blockingIssuesCount * 28 - candidate.warningIssuesCount * 4)
  const antiAi = Math.max(0, Math.min(100, 100 - slop.slopPenalty * 6.5))
  const driftPenalty = driftReport
    ? driftReport.fingerprintDriftScore * 38 + driftReport.alerts.length * 8
    : 0
  const styleFidelity = Math.max(0, Math.min(100, 100 - driftPenalty))
  const properNounIntegrity = Math.max(0, 100 - severeBrokenNouns * 35 - softDropPenalty)
  const narrativeTension = estimateNarrativeTensionScore(candidate.content)

  const hardPassed =
    candidate.content.trim().length > 0
    && candidate.blockingIssuesCount === 0
    && !hasSevereProperNounViolation(nounInv)

  return {
    objectives: {
      consistency: Number(consistency.toFixed(2)),
      antiAi: Number(antiAi.toFixed(2)),
      styleFidelity: Number(styleFidelity.toFixed(2)),
      properNounIntegrity: Number(properNounIntegrity.toFixed(2)),
      narrativeTension,
    },
    hardPassed,
  }
}

export function createParetoRepairTracker(): ParetoRepairTracker {
  return {
    candidates: [],
    snapshots: new Map<string, ParetoCandidateSnapshot>(),
    trajectory: [],
  }
}

export function recordParetoCandidate(
  tracker: ParetoRepairTracker,
  snapshot: ParetoCandidateSnapshot,
): void {
  const existingIdx = tracker.candidates.findIndex((item) => item.id === snapshot.id)
  const candidate: ChapterCandidateInput = {
    id: snapshot.id,
    label: snapshot.label,
    content: snapshot.content,
    blockingIssuesCount: snapshot.blockingCount,
    warningIssuesCount: snapshot.warningCount,
  }
  if (existingIdx >= 0) {
    tracker.candidates[existingIdx] = candidate
  } else {
    tracker.candidates.push(candidate)
  }
  tracker.snapshots.set(snapshot.id, snapshot)
  tracker.trajectory.push({
    round: snapshot.round,
    blockingCount: snapshot.blockingCount,
    warningCount: snapshot.warningCount,
    slopPenalty: snapshot.slopPenalty,
  })
}

export function shouldRollbackOnBlockingIncrease(prevBlocking: number, nextBlocking: number): boolean {
  return nextBlocking > prevBlocking
}

/** 检测返修轨迹中的平台期、震荡与阻塞数恶化退化。 */
export function evaluateRevisionTrajectory(points: readonly RevisionTrajectoryPoint[]): TrajectoryEvaluation {
  if (points.length < 2) return { status: "continue", stopRecommended: false }
  const last = points[points.length - 1]
  const prev = points[points.length - 2]

  if (points.length >= 3) {
    const p2 = points[points.length - 3]
    const oscillated =
      p2.blockingCount === last.blockingCount
      && prev.blockingCount !== last.blockingCount
    if (oscillated) {
      return {
        status: "oscillation",
        stopRecommended: true,
        reason: `返修阻塞数出现往返震荡（${p2.blockingCount} -> ${prev.blockingCount} -> ${last.blockingCount}）`,
      }
    }
    const plateaued =
      p2.blockingCount === prev.blockingCount
      && prev.blockingCount === last.blockingCount
      && Math.abs(last.slopPenalty - prev.slopPenalty) < 0.5
      && Math.abs(prev.slopPenalty - p2.slopPenalty) < 0.5
    if (plateaued) {
      return {
        status: "plateau",
        stopRecommended: true,
        reason: "连续三轮阻塞数与 slop 分无显著改善，已进入平台期",
      }
    }
  }
  if (last.blockingCount > prev.blockingCount) {
    return {
      status: "regression",
      stopRecommended: true,
      reason: `阻塞问题数上升（${prev.blockingCount} -> ${last.blockingCount}）`,
    }
  }
  return { status: "continue", stopRecommended: false }
}

/** 仅当存在 >= 2 个通过硬约束的候选稿时执行五维帕累托择优并返回需原子恢复的快照。 */
export function selectParetoBestSnapshot(params: {
  tracker: ParetoRepairTracker
  baselineText: string
  currentContent: string
  currentBlockingCount: number
  protectedProperNouns: readonly string[]
  weights?: ParetoObjectiveWeights
}): { snapshot: ParetoCandidateSnapshot; reason: string } | null {
  const { tracker, baselineText, currentContent, currentBlockingCount, protectedProperNouns } = params
  if (tracker.candidates.length < 2) return null

  const weights = params.weights ?? DEFAULT_OBJECTIVE_WEIGHTS
  const evaluated = tracker.candidates.map((cand) => {
    const result = buildObjectiveVector(cand, baselineText, protectedProperNouns)
    return {
      id: cand.id,
      payload: cand,
      objectives: result.objectives,
      hardConstraintsPassed: result.hardPassed,
    }
  })

  const feasibleCount = evaluated.filter((item) => item.hardConstraintsPassed).length
  if (feasibleCount < 2) return null

  const feasible = evaluated.filter((item) => item.hardConstraintsPassed)
  const infeasible = evaluated.filter((item) => !item.hardConstraintsPassed)
  const fRes = sortPoolByPareto(feasible, 1, weights)
  const iRes = sortPoolByPareto(infeasible, fRes.nextRank, weights)
  const best = [...fRes.ranked, ...iRes.ranked][0]
  if (
    !best
    || !best.hardConstraintsPassed
    || best.payload.content.trim().length === 0
    || best.payload.blockingIssuesCount > currentBlockingCount
    || best.payload.content === currentContent
  ) {
    return null
  }
  const snapshot = tracker.snapshots.get(best.payload.id)
  if (!snapshot) return null
  return {
    snapshot,
    reason: `帕累托五维择优采纳 [${best.payload.label}]（Rank=${best.paretoRank}, score=${best.scalarizedScore}）`,
  }
}
