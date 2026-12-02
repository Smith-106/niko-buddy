/**
 * multi-scorer.ts — G4 离线多评分器聚合 + 小样本人工真值偏差校准引擎（纯 TS，零 @/ 依赖）。
 *
 * 纪律：
 * - productHardGate 恒为 false，gatePriority 恒为 Consistency(P0) > Anti-AI(P1) > Quality(P2)；
 * - 任意评分器或人工真值标注 `p0ConsistencyFailed: true` 即对章节施加 P0 一票否决，高文学分不得覆盖；
 * - 供 Node 24 CLI (`scripts/eval/multi-scorer.mjs`) 与 Vitest 同源直引，零逻辑漂移。
 */

export type EvalDimensionKey =
  | "overall"
  | "thrill"
  | "pacing"
  | "hook"
  | "conflict"
  | "character"
  | "continuity"

export const EVAL_DIMENSIONS: readonly EvalDimensionKey[] = [
  "overall",
  "thrill",
  "pacing",
  "hook",
  "conflict",
  "character",
  "continuity",
]

export interface ScorerBallot {
  chapterId: string
  scorerId: string
  scores: Partial<Record<EvalDimensionKey, number>>
  p0ConsistencyFailed?: boolean
  notes?: string
}

export interface HumanTruthSample {
  chapterId: string
  annotatorId: string
  scores: Partial<Record<EvalDimensionKey, number>>
  p0ConsistencyFailed?: boolean
  rationale?: string
}

export interface MultiScorerConfig {
  thrillTarget: number
  pacingTarget: number
  spearmanWarnThreshold: number
  biasWarnThreshold: number
  productHardGate: false
}

export const DEFAULT_MULTI_SCORER_CONFIG: MultiScorerConfig = {
  thrillTarget: 8.5,
  pacingTarget: 8.5,
  spearmanWarnThreshold: 0.6,
  biasWarnThreshold: 0.75,
  productHardGate: false,
}

export interface DimensionAggregation {
  median: number | null
  trimmedMean: number | null
  min: number | null
  max: number | null
  spread: number | null
  count: number
}

export interface ChapterAggregation {
  chapterId: string
  scorerCount: number
  scorerIds: string[]
  p0Vetoed: boolean
  verdict: "blocked_by_p0" | "needs_thrill_pacing_lift" | "pass"
  dimensions: Record<EvalDimensionKey, DimensionAggregation>
  rawOverallMedian: number | null
  calibratedOverallMedian: number | null
}

export interface PairwiseScorerAgreement {
  scorerA: string
  scorerB: string
  dimension: EvalDimensionKey
  sharedChapters: number
  spearman: number | null
  mae: number | null
}

export interface DimensionCalibration {
  dimension: EvalDimensionKey
  sampleCount: number
  modelMean: number | null
  humanMean: number | null
  meanBias: number | null
  mae: number | null
  spearman: number | null
  biasAlert: boolean
  agreementAlert: boolean
}

export interface TargetedDimensionDiagnostic {
  dimension: "thrill" | "pacing"
  target: number
  corpusMedian: number | null
  belowTargetChapters: Array<{ chapterId: string; median: number; gap: number }>
  recommendation: string
}

export interface MultiScorerDatasetInput {
  ballots: readonly ScorerBallot[]
  humanTruth?: readonly HumanTruthSample[]
  config?: Partial<MultiScorerConfig>
}

export interface MultiScorerReport {
  productHardGate: false
  gatePriority: "Consistency(P0) > Anti-AI(P1) > Quality(P2)"
  config: MultiScorerConfig
  chapterCount: number
  scorerIds: string[]
  p0VetoedChapters: string[]
  corpusSummary: {
    overallMedian: number | null
    calibratedOverallMedian: number | null
    thrillMedian: number | null
    pacingMedian: number | null
  }
  chapters: ChapterAggregation[]
  pairwiseAgreement: PairwiseScorerAgreement[]
  humanCalibration: {
    sampleCount: number
    dimensions: Record<EvalDimensionKey, DimensionCalibration>
  }
  targetedDiagnostics: {
    thrill: TargetedDimensionDiagnostic
    pacing: TargetedDimensionDiagnostic
  }
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v)
}

export function computeMedian(values: readonly number[]): number | null {
  const valid = values.filter(isFiniteNumber).slice().sort((a, b) => a - b)
  if (valid.length === 0) return null
  const mid = Math.floor(valid.length / 2)
  if (valid.length % 2 === 1) return round3(valid[mid]!)
  return round3((valid[mid - 1]! + valid[mid]!) / 2)
}

export function computeTrimmedMean(
  values: readonly number[],
  trimRatio = 0.2,
): number | null {
  const valid = values.filter(isFiniteNumber).slice().sort((a, b) => a - b)
  if (valid.length === 0) return null
  const clampedRatio = Math.max(0, Math.min(0.45, trimRatio))
  const trimEachSide = valid.length >= 3 ? Math.floor(valid.length * clampedRatio) : 0
  const sliced = valid.slice(trimEachSide, valid.length - trimEachSide)
  const pool = sliced.length > 0 ? sliced : valid
  const sum = pool.reduce((acc, v) => acc + v, 0)
  return round3(sum / pool.length)
}

function computeAverageRanks(values: readonly number[]): number[] {
  const indexed = values.map((v, idx) => ({ v, idx })).sort((a, b) => a.v - b.v)
  const ranks = new Array<number>(values.length)
  let i = 0
  while (i < indexed.length) {
    let j = i + 1
    while (j < indexed.length && indexed[j]!.v === indexed[i]!.v) {
      j += 1
    }
    const avgRank = (i + 1 + j) / 2
    for (let k = i; k < j; k += 1) {
      ranks[indexed[k]!.idx] = avgRank
    }
    i = j
  }
  return ranks
}

/**
 * 计算两列等长分数的 Spearman 等级相关系数（含并列平均秩 tie-rank）。
 * 样本数 `< 3` 或任一序列方差为 0 时返回 `null`。
 */
export function computeSpearmanRankCorrelation(
  xs: readonly number[],
  ys: readonly number[],
): number | null {
  const len = Math.min(xs.length, ys.length)
  const pairs: Array<[number, number]> = []
  for (let i = 0; i < len; i += 1) {
    if (isFiniteNumber(xs[i]) && isFiniteNumber(ys[i])) {
      pairs.push([xs[i]!, ys[i]!])
    }
  }
  if (pairs.length < 3) return null
  const rankX = computeAverageRanks(pairs.map((p) => p[0]))
  const rankY = computeAverageRanks(pairs.map((p) => p[1]))
  const meanX = rankX.reduce((a, b) => a + b, 0) / rankX.length
  const meanY = rankY.reduce((a, b) => a + b, 0) / rankY.length

  let cov = 0
  let varX = 0
  let varY = 0
  for (let i = 0; i < rankX.length; i += 1) {
    const dx = rankX[i]! - meanX
    const dy = rankY[i]! - meanY
    cov += dx * dy
    varX += dx * dx
    varY += dy * dy
  }
  if (varX === 0 || varY === 0) return null
  return round3(cov / Math.sqrt(varX * varY))
}

export function computeMae(
  predicted: readonly number[],
  truth: readonly number[],
): number | null {
  const len = Math.min(predicted.length, truth.length)
  let sum = 0
  let count = 0
  for (let i = 0; i < len; i += 1) {
    if (isFiniteNumber(predicted[i]) && isFiniteNumber(truth[i])) {
      sum += Math.abs(predicted[i]! - truth[i]!)
      count += 1
    }
  }
  if (count === 0) return null
  return round3(sum / count)
}

function emptyDimAggregation(): DimensionAggregation {
  return { median: null, trimmedMean: null, min: null, max: null, spread: null, count: 0 }
}

function aggregateDimensionValues(values: readonly number[]): DimensionAggregation {
  const valid = values.filter(isFiniteNumber)
  if (valid.length === 0) return emptyDimAggregation()
  const minVal = Math.min(...valid)
  const maxVal = Math.max(...valid)
  return {
    median: computeMedian(valid),
    trimmedMean: computeTrimmedMean(valid),
    min: round3(minVal),
    max: round3(maxVal),
    spread: round3(maxVal - minVal),
    count: valid.length,
  }
}

export function evaluateMultiScorerDataset(
  input: MultiScorerDatasetInput,
): MultiScorerReport {
  const config: MultiScorerConfig = {
    thrillTarget: input.config?.thrillTarget ?? DEFAULT_MULTI_SCORER_CONFIG.thrillTarget,
    pacingTarget: input.config?.pacingTarget ?? DEFAULT_MULTI_SCORER_CONFIG.pacingTarget,
    spearmanWarnThreshold:
      input.config?.spearmanWarnThreshold ?? DEFAULT_MULTI_SCORER_CONFIG.spearmanWarnThreshold,
    biasWarnThreshold: input.config?.biasWarnThreshold ?? DEFAULT_MULTI_SCORER_CONFIG.biasWarnThreshold,
    productHardGate: false,
  }

  const ballots = input.ballots ?? []
  const humanTruth = input.humanTruth ?? []
  const chapterOrder: string[] = []
  const byChapter = new Map<string, ScorerBallot[]>()
  const scorerSet = new Set<string>()

  for (const ballot of ballots) {
    if (!ballot.chapterId || !ballot.scorerId) continue
    scorerSet.add(ballot.scorerId)
    let arr = byChapter.get(ballot.chapterId)
    if (!arr) {
      arr = []
      byChapter.set(ballot.chapterId, arr)
      chapterOrder.push(ballot.chapterId)
    }
    arr.push(ballot)
  }

  const humanByChapter = new Map<string, HumanTruthSample[]>()
  for (const sample of humanTruth) {
    if (!sample.chapterId) continue
    let arr = humanByChapter.get(sample.chapterId)
    if (!arr) {
      arr = []
      humanByChapter.set(sample.chapterId, arr)
    }
    arr.push(sample)
  }

  // 先做分章维度聚合（尚未扣除系统偏差）
  const rawChapters = chapterOrder.map((chapterId) => {
    const chBallots = byChapter.get(chapterId) ?? []
    const chHuman = humanByChapter.get(chapterId) ?? []
    const p0Vetoed =
      chBallots.some((b) => b.p0ConsistencyFailed === true)
      || chHuman.some((h) => h.p0ConsistencyFailed === true)
    const scorerIds = [...new Set(chBallots.map((b) => b.scorerId))]
    const dimensions = {} as Record<EvalDimensionKey, DimensionAggregation>
    for (const dim of EVAL_DIMENSIONS) {
      const vals = chBallots
        .map((b) => b.scores[dim])
        .filter(isFiniteNumber)
      dimensions[dim] = aggregateDimensionValues(vals)
    }
    return { chapterId, scorerCount: scorerIds.length, scorerIds, p0Vetoed, dimensions }
  })

  // 计算模型-人工真值校准参数
  const humanCalibrationDims = {} as Record<EvalDimensionKey, DimensionCalibration>
  const sharedChapters = rawChapters.filter((c) => humanByChapter.has(c.chapterId))
  for (const dim of EVAL_DIMENSIONS) {
    const preds: number[] = []
    const truths: number[] = []
    for (const ch of sharedChapters) {
      const pred = ch.dimensions[dim].median
      const humanVals = (humanByChapter.get(ch.chapterId) ?? [])
        .map((h) => h.scores[dim])
        .filter(isFiniteNumber)
      const truth = computeMedian(humanVals)
      if (pred !== null && truth !== null) {
        preds.push(pred)
        truths.push(truth)
      }
    }
    if (preds.length === 0) {
      humanCalibrationDims[dim] = {
        dimension: dim,
        sampleCount: 0,
        modelMean: null,
        humanMean: null,
        meanBias: null,
        mae: null,
        spearman: null,
        biasAlert: false,
        agreementAlert: false,
      }
      continue
    }
    const modelMean = round3(preds.reduce((a, b) => a + b, 0) / preds.length)
    const humanMean = round3(truths.reduce((a, b) => a + b, 0) / truths.length)
    const meanBias = round3(modelMean - humanMean)
    const mae = computeMae(preds, truths)
    const spearman = computeSpearmanRankCorrelation(preds, truths)
    humanCalibrationDims[dim] = {
      dimension: dim,
      sampleCount: preds.length,
      modelMean,
      humanMean,
      meanBias,
      mae,
      spearman,
      biasAlert: Math.abs(meanBias) >= config.biasWarnThreshold,
      agreementAlert: spearman !== null && spearman < config.spearmanWarnThreshold,
    }
  }

  const overallBias = humanCalibrationDims.overall.meanBias ?? 0

  const chapters: ChapterAggregation[] = rawChapters.map((ch) => {
    const rawOverallMedian = ch.dimensions.overall.median
    const calibratedOverallMedian =
      rawOverallMedian !== null
        ? round3(Math.max(0, Math.min(10, rawOverallMedian - overallBias)))
        : null
    const thrillMedian = ch.dimensions.thrill.median
    const pacingMedian = ch.dimensions.pacing.median
    const verdict: ChapterAggregation["verdict"] = ch.p0Vetoed
      ? "blocked_by_p0"
      : (thrillMedian !== null && thrillMedian < config.thrillTarget)
          || (pacingMedian !== null && pacingMedian < config.pacingTarget)
        ? "needs_thrill_pacing_lift"
        : "pass"
    return {
      ...ch,
      verdict,
      rawOverallMedian,
      calibratedOverallMedian,
    }
  })

  // 评分器两两 Spearman 秩相关（overall / thrill / pacing）
  const scorerIds = [...scorerSet].sort()
  const pairwiseAgreement: PairwiseScorerAgreement[] = []
  const agreementDims: readonly EvalDimensionKey[] = ["overall", "thrill", "pacing"]
  for (let i = 0; i < scorerIds.length; i += 1) {
    for (let j = i + 1; j < scorerIds.length; j += 1) {
      const scorerA = scorerIds[i]!
      const scorerB = scorerIds[j]!
      for (const dim of agreementDims) {
        const xs: number[] = []
        const ys: number[] = []
        for (const chapterId of chapterOrder) {
          const chBallots = byChapter.get(chapterId) ?? []
          const aScore = chBallots.find((b) => b.scorerId === scorerA)?.scores[dim]
          const bScore = chBallots.find((b) => b.scorerId === scorerB)?.scores[dim]
          if (isFiniteNumber(aScore) && isFiniteNumber(bScore)) {
            xs.push(aScore)
            ys.push(bScore)
          }
        }
        pairwiseAgreement.push({
          scorerA,
          scorerB,
          dimension: dim,
          sharedChapters: xs.length,
          spearman: computeSpearmanRankCorrelation(xs, ys),
          mae: computeMae(xs, ys),
        })
      }
    }
  }

  const buildTargetedDiagnostic = (
    dimension: "thrill" | "pacing",
    target: number,
    recommendation: string,
  ): TargetedDimensionDiagnostic => {
    const chMedians = chapters
      .map((c) => ({ chapterId: c.chapterId, median: c.dimensions[dimension].median }))
      .filter((item): item is { chapterId: string; median: number } => item.median !== null)
    const corpusMedian = computeMedian(chMedians.map((item) => item.median))
    const belowTargetChapters = chMedians
      .filter((item) => item.median < target)
      .map((item) => ({
        chapterId: item.chapterId,
        median: item.median,
        gap: round3(target - item.median),
      }))
    return {
      dimension,
      target,
      corpusMedian,
      belowTargetChapters,
      recommendation,
    }
  }

  const rawOverallMedians = chapters
    .map((c) => c.rawOverallMedian)
    .filter(isFiniteNumber)
  const calibratedOverallMedians = chapters
    .map((c) => c.calibratedOverallMedian)
    .filter(isFiniteNumber)

  const thrillDiag = buildTargetedDiagnostic(
    "thrill",
    config.thrillTarget,
    "强化压迫源→主角主动反击/抉择→具象收益兑现链路，优先通过结构重排替代空洞加词",
  )
  const pacingDiag = buildTargetedDiagnostic(
    "pacing",
    config.pacingTarget,
    "压缩开篇滞后铺垫与解释腔总结，加快事件切换节拍并在章尾落出高张力悬念钩子",
  )

  return {
    productHardGate: false,
    gatePriority: "Consistency(P0) > Anti-AI(P1) > Quality(P2)",
    config,
    chapterCount: chapters.length,
    scorerIds,
    p0VetoedChapters: chapters.filter((c) => c.p0Vetoed).map((c) => c.chapterId),
    corpusSummary: {
      overallMedian: computeMedian(rawOverallMedians),
      calibratedOverallMedian: computeMedian(calibratedOverallMedians),
      thrillMedian: thrillDiag.corpusMedian,
      pacingMedian: pacingDiag.corpusMedian,
    },
    chapters,
    pairwiseAgreement,
    humanCalibration: {
      sampleCount: sharedChapters.length,
      dimensions: humanCalibrationDims,
    },
    targetedDiagnostics: {
      thrill: thrillDiag,
      pacing: pacingDiag,
    },
  }
}
