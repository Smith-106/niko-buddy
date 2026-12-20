/**
 * eval-harness.ts — F1 G1 骨架：评测执行器。
 *
 * 硬共识（eval-g1-skeleton.md）：
 *  - harness 必须注入 assemble 步骤（tier 在装配期判定）— 调用方提供
 *    assemble 函数（ContextPack 产出），harness 经 contextPackToAssembledView
 *    转视图后喂 L1/L2；L3 由调用方提供 findings（复用 checkContinuity）。
 *  - C9: replayOnlyFailed 默认 true（仅重跑失败 case）。
 */
import type { ContextPack } from "../../src/lib/novel/context/context-engine"
import type { ContinuityFinding } from "../../src/lib/novel/review/deterministic-continuity-engine"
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

  if (selected.length === 0) {
    const l1 = aggregateLayer([], "L1")
    const l2 = aggregateLayer([], "L2")
    const l3 = aggregateLayer([], "L3")
    return {
      config,
      cases: [],
      aggregate: {
        overall: false,
        layers: { L1: l1, L2: l2, L3: l3 },
        verdict: "FAIL (empty)",
      },
    }
  }

  const results: EvalCaseResult[] = []
  for (const caseItem of selected) {
    const result = await runEvalCase(caseItem, options)
    if (replayOnlyFailed && result.passed) continue
    results.push(result)
  }

  // C9：存在选中用例且全部通过、replayOnlyFailed 过滤后为空 → 视为跳过通过
  if (results.length === 0 && replayOnlyFailed) {
    const skippedLayer = (layer: "L1" | "L2" | "L3"): LayerResult => ({
      layer,
      pass: true,
      score: 1,
      detail: { skipped: true },
    })
    const l1 = skippedLayer("L1")
    const l2 = skippedLayer("L2")
    const l3 = skippedLayer("L3")
    return {
      config,
      cases: [],
      aggregate: aggregate(l1, l2, l3, config.thresholds),
    }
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
    return { layer, pass: false, score: 0, detail: { reason: "empty" } }
  }
  const scores = results.map((r) => r.layers[layer].score)
  const score = scores.reduce((a, b) => a + b, 0) / scores.length
  const pass = results.every((r) => r.layers[layer].pass)
  return { layer, pass, score, detail: { cases: results.length } }
}

// ----------------------------------------------------------------------------
// MOD-14: 离线零 API Binoculars 风格滑动窗口统计对比与人类基线 FPR 评测（已抽离至 ./binoculars-contrast）
// ----------------------------------------------------------------------------

export type {
  BinocularsContrastOptions,
  BinocularsContrastMetric,
  OfflineAiEvalSample,
  OfflineAiEvalSampleResult,
  OfflineAiFprReport,
} from "./binoculars-contrast"
export { computeBinocularsContrastMetric, evaluateOfflineAiDetectionFpr } from "./binoculars-contrast"
