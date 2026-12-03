/**
 * eval-harness.ts — F1 G1 骨架：评测执行器。
 *
 * 硬共识（eval-g1-skeleton.md）：
 *  - harness 必须注入 assemble 步骤（tier 在装配期判定）— 调用方提供
 *    assemble 函数（ContextPack 产出），harness 经 contextPackToAssembledView
 *    转视图后喂 L1/L2；L3 由调用方提供 findings（复用 checkContinuity）。
 *  - C9: replayOnlyFailed 默认 true（仅重跑失败 case）。
 */
import type { ContextPack } from "../../src/lib/novel/context-engine"
import type { ContinuityFinding } from "../../src/lib/novel/deterministic-continuity-engine"
import type {
  EvalCase,
  EvalRunConfig,
  EvalCaseResult,
  EvalRunResult,
  LayerResult,
} from "./eval-schema"
import { computeL1, computeL2, computeL3, aggregate } from "./eval-metrics"
import { contextPackToAssembledView } from "./eval-adapters"
import type { AssembledContextView } from "./eval-adapters"
import type { SecondSignalReport } from "./eval-second-signal"
import { slopScore } from "../../src/lib/novel/mechanical-slop-core"

/** 装配函数：case → ContextPack（tier 在装配期判定）。 */
export type AssembleFn = (caseItem: EvalCase) => Promise<ContextPack>

/** L3 信号源：case → findings（复用 checkContinuity 的调用方接线）。 */
export type L3FindingsFn = (caseItem: EvalCase, pack: ContextPack) => Promise<ContinuityFinding[]>

/** L3 第二信号源：case → 义务三元组 vs 生成段比对报告（独立 warning 通道）。 */
export type SecondSignalFn = (
  caseItem: EvalCase,
  pack: ContextPack,
) => SecondSignalReport | Promise<SecondSignalReport>

export interface RunEvalCaseOptions {
  assemble: AssembleFn
  l3Findings?: L3FindingsFn
  secondSignal?: SecondSignalFn
  thresholds?: EvalRunConfig["thresholds"]
}

/** 单 case 运行：assemble → view → L1/L2/L3 → 聚合。 */
export async function runEvalCase(
  caseItem: EvalCase,
  options: RunEvalCaseOptions,
): Promise<EvalCaseResult> {
  const pack = await options.assemble(caseItem)
  const view: AssembledContextView = contextPackToAssembledView(pack)

  const l1 = computeL1(caseItem.goldChunks, view)
  const l2 = computeL2(caseItem.poisonChunks, view)
  const l3: LayerResult = options.l3Findings
    ? computeL3(await options.l3Findings(caseItem, pack))
    : { layer: "L3", pass: true, score: 0, detail: { skipped: true } }

  const secondSignal: SecondSignalReport | undefined = options.secondSignal
    ? await options.secondSignal(caseItem, pack)
    : undefined

  const agg = aggregate(l1, l2, l3, options.thresholds)
  return {
    caseId: caseItem.id,
    passed: agg.overall,
    layers: { L1: l1, L2: l2, L3: l3 },
    rejections: [],
    secondSignal,
  }
}

/** 全套运行：C9 replayOnlyFailed 默认 true。 */
export async function runEvalSuite(
  cases: readonly EvalCase[],
  options: RunEvalCaseOptions,
  config: EvalRunConfig = { replayOnlyFailed: true, thresholds: { l1Min: 0.95, l2Min: 0.99, l3Max: 0.01 } },
): Promise<EvalRunResult> {
  const replayOnlyFailed = config.replayOnlyFailed ?? true
  const caseIds = config.caseIds
  const selected = cases.filter((c) => {
    if (caseIds && !caseIds.includes(c.id)) return false
    return true
  })

  const results: EvalCaseResult[] = []
  for (const caseItem of selected) {
    const result = await runEvalCase(caseItem, options)
    if (replayOnlyFailed && result.passed) continue
    results.push(result)
  }

  const l1 = aggregateLayer(results, "L1")
  const l2 = aggregateLayer(results, "L2")
  const l3 = aggregateLayer(results, "L3")
  const aggregateResult = aggregate(l1, l2, l3, config.thresholds)

  return {
    config,
    cases: results,
    aggregate: aggregateResult,
  }
}

function aggregateLayer(results: EvalCaseResult[], layer: "L1" | "L2" | "L3"): LayerResult {
  if (results.length === 0) {
    return { layer, pass: true, score: 1, detail: { skipped: true } }
  }
  const scores = results.map((r) => r.layers[layer].score)
  const score = scores.reduce((a, b) => a + b, 0) / scores.length
  const pass = results.every((r) => r.layers[layer].pass)
  return { layer, pass, score, detail: { cases: results.length } }
}

// ----------------------------------------------------------------------------
// MOD-14: 离线零 API Binoculars 风格滑动窗口统计对比与人类基线 FPR 评测
// ----------------------------------------------------------------------------

export interface BinocularsContrastOptions {
  windowSize?: number
  stepSize?: number
  aiScoreThreshold?: number
}

export interface BinocularsContrastMetric {
  contrastRatio: number
  observerSurprise: number
  performerPredictability: number
  meanWindowDiversity: number
  windowEntropyStd: number
  globalBigramDiversity: number
  sentenceLengthCV: number
  slopPenalty: number
  aiLikelihoodScore: number
  predictedLabel: "human" | "ai"
  windowCount: number
}

export interface OfflineAiEvalSample {
  id: string
  text: string
  label: "human" | "ai"
}

export interface OfflineAiEvalSampleResult {
  id: string
  actualLabel: "human" | "ai"
  predictedLabel: "human" | "ai"
  aiLikelihoodScore: number
  contrastRatio: number
  slopPenalty: number
}

export interface OfflineAiFprReport {
  humanTotal: number
  falsePositives: number
  fpr: number
  aiTotal: number
  truePositives: number
  recall: number
  precision: number
  f1: number
  meanHumanContrast: number
  meanAiContrast: number
  perSample: OfflineAiEvalSampleResult[]
}

function shannonCharEntropy(chars: readonly string[]): number {
  if (chars.length === 0) return 0
  const freq = new Map<string, number>()
  for (const ch of chars) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1)
  }
  let h = 0
  const n = chars.length
  for (const count of freq.values()) {
    const p = count / n
    h -= p * Math.log2(p)
  }
  return h
}

function bigramDiversityOf(chars: readonly string[]): number {
  if (chars.length < 2) return chars.length === 1 ? 1 : 0
  const bigrams = new Set<string>()
  const total = chars.length - 1
  for (let i = 0; i < total; i += 1) {
    bigrams.add(`${chars[i]}${chars[i + 1]}`)
  }
  return bigrams.size / total
}

function stripEvalFrontmatter(raw: string): string {
  return raw.replace(/^\uFEFF/, "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
}

/**
 * Binoculars 启发式滑动窗口统计对比指标（零 API / 零 LLM / 全确定性）。
 */
export function computeBinocularsContrastMetric(
  rawText: string,
  options: BinocularsContrastOptions = {},
): BinocularsContrastMetric {
  const windowSize = Math.max(24, options.windowSize ?? 80)
  const stepSize = Math.max(8, options.stepSize ?? 30)
  const threshold = options.aiScoreThreshold ?? 0.5
  const clean = stripEvalFrontmatter(rawText)
  const chars = Array.from(clean.replace(/\s+/g, ""))

  if (chars.length === 0) {
    return {
      contrastRatio: 1,
      observerSurprise: 0,
      performerPredictability: 0,
      meanWindowDiversity: 0,
      windowEntropyStd: 0,
      globalBigramDiversity: 0,
      sentenceLengthCV: 0,
      slopPenalty: 0,
      aiLikelihoodScore: 0,
      predictedLabel: "human",
      windowCount: 0,
    }
  }

  const windows: string[][] = []
  if (chars.length <= windowSize) {
    windows.push(chars)
  } else {
    for (let i = 0; i + windowSize <= chars.length; i += stepSize) {
      windows.push(chars.slice(i, i + windowSize))
    }
    const lastStart = chars.length - windowSize
    if (lastStart > 0 && lastStart % stepSize !== 0) {
      windows.push(chars.slice(lastStart))
    }
  }

  const entropies = windows.map((w) => shannonCharEntropy(w) / Math.max(1, Math.log2(w.length)))
  const diversities = windows.map((w) => bigramDiversityOf(w))
  const meanWindowDiversity = diversities.reduce((a, b) => a + b, 0) / diversities.length
  const meanEntropy = entropies.reduce((a, b) => a + b, 0) / entropies.length
  const windowEntropyStd = Math.sqrt(
    entropies.reduce((acc, e) => acc + (e - meanEntropy) ** 2, 0) / entropies.length,
  )

  const globalBigramDiversity = bigramDiversityOf(chars)
  const slop = slopScore(clean)
  const sentenceLengthCV = slop.sentenceLengthCV

  const observerSurprise =
    0.55 * globalBigramDiversity +
    0.25 * Math.min(1, sentenceLengthCV / 0.75) +
    0.20 * Math.min(1, windowEntropyStd * 8 + 0.35)

  const performerPredictability = Math.min(
    1.25,
    0.35 +
      (slop.slopPenalty / 10) * 0.55 +
      Math.max(0, 0.75 - meanWindowDiversity) * 0.55 +
      (slop.transitionOpenerRatio > 0.3 ? 0.15 : 0),
  )

  const contrastRatio = observerSurprise / Math.max(0.1, performerPredictability)
  const aiLikelihoodScore = 1 / (1 + Math.exp((contrastRatio - 0.85) * 4.5))
  const predictedLabel: "human" | "ai" = aiLikelihoodScore >= threshold ? "ai" : "human"

  return {
    contrastRatio,
    observerSurprise,
    performerPredictability,
    meanWindowDiversity,
    windowEntropyStd,
    globalBigramDiversity,
    sentenceLengthCV,
    slopPenalty: slop.slopPenalty,
    aiLikelihoodScore,
    predictedLabel,
    windowCount: windows.length,
  }
}

/**
 * 离线零 API 评测人类基线误报率 (FPR) 与 AI 召回率 (Recall)。
 */
export function evaluateOfflineAiDetectionFpr(
  samples: readonly OfflineAiEvalSample[],
  options: BinocularsContrastOptions = {},
): OfflineAiFprReport {
  let humanTotal = 0
  let falsePositives = 0
  let aiTotal = 0
  let truePositives = 0
  let humanContrastSum = 0
  let aiContrastSum = 0

  const perSample: OfflineAiEvalSampleResult[] = []

  for (const sample of samples) {
    const metric = computeBinocularsContrastMetric(sample.text, options)
    if (sample.label === "human") {
      humanTotal += 1
      humanContrastSum += metric.contrastRatio
      if (metric.predictedLabel === "ai") falsePositives += 1
    } else {
      aiTotal += 1
      aiContrastSum += metric.contrastRatio
      if (metric.predictedLabel === "ai") truePositives += 1
    }
    perSample.push({
      id: sample.id,
      actualLabel: sample.label,
      predictedLabel: metric.predictedLabel,
      aiLikelihoodScore: metric.aiLikelihoodScore,
      contrastRatio: metric.contrastRatio,
      slopPenalty: metric.slopPenalty,
    })
  }

  const fpr = humanTotal === 0 ? 0 : falsePositives / humanTotal
  const recall = aiTotal === 0 ? 0 : truePositives / aiTotal
  const predictedPositive = truePositives + falsePositives
  const precision = predictedPositive === 0 ? 1 : truePositives / predictedPositive
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall)

  return {
    humanTotal,
    falsePositives,
    fpr,
    aiTotal,
    truePositives,
    recall,
    precision,
    f1,
    meanHumanContrast: humanTotal === 0 ? 0 : humanContrastSum / humanTotal,
    meanAiContrast: aiTotal === 0 ? 0 : aiContrastSum / aiTotal,
    perSample,
  }
}
