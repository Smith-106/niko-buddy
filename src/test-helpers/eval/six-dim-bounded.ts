/**
 * six-dim-bounded.ts — T24 六维评审有界并发与硬短路运行器（offline-eval / 契约测试辅助模块）
 *
 * 定位（P1-E / P1-3 收口迁移至 `src/test-helpers/eval/`）：
 *   从 `src/lib/novel/packs/quality-six-dim-pack.ts` 迁出：生产包保留
 *   `createQualitySixDimPack` / `QUALITY_SIX_DIM_PACK_ID` / `SIX_DIM_KEY_GATE` /
 *   `QualitySixDimInputs`，避免影响生产主链 `runSixDimensionReview` 的 1x 全六维并发时延
 *   与 Track B 全六维诊断；本模块承接零生产消费者的有界并发运行器与裁定辅助函数。
 *
 * 蓝图 §6 T24 (TASK-P3-24):
 *   - 按门优先级分组（GATE_PRIORITY_ORDER），组内有界并发（默认 3，任务口径 2-3）；
 *   - P0/P1 组 fail 时经 T23 hardShortCircuit 短路后续低优先级组（复用 rule-stack 语义，
 *     Quality 永不触发短路）。
 *
 * ADR-19 边界: 本模块零模型调用，evaluate 回调由调用方注入。
 *
 * @license MIT © Niko Buddy
 */

import { GATE_PRIORITY_ORDER, type GateKey } from "@/lib/novel/review/audit-taxonomy"
import { hardShortCircuit, type GateVerdict } from "@/lib/novel/governance/rule-stack"
import type { DimensionReviewResult, SixReviewDimensionKey } from "@/lib/novel/review/dimension-review-adapter"
import { SIX_DIM_KEY_GATE } from "@/lib/novel/packs/quality-six-dim-pack"

// ============================================================================
// 类型与常量
// ============================================================================

/** 有界并发默认值（任务口径 2-3，取上界 3）。 */
export const DEFAULT_SIX_DIM_CONCURRENCY = 3

/** 有界并发运行结果（skippedKeys = 被硬短路跳过的维）。 */
export interface SixDimBoundedRunResult<K extends string> {
  /** 已评估维的结果（skipped 维不出现）。 */
  readonly results: Partial<Record<K, DimensionReviewResult>>
  /** 被短路跳过的维（保规范序）。 */
  readonly skippedKeys: readonly K[]
  /** 触发短路的门（未短路为 null）。 */
  readonly shortCircuitGate: GateKey | null
}

// ============================================================================
// 有界并发 + 硬短路运行器
// ============================================================================

/**
 * 六维评审裁定（T23 hardShortCircuit 输入口径）:
 *   status==="error" 或任一 issue severity==="error" → "fail"，否则 "pass"。
 * （对齐 severityForIssue 的维度状态权威语义：error 态维度即失败。）
 */
export function deriveSixDimVerdict(result: DimensionReviewResult): GateVerdict {
  const failed =
    result.status === "error" || result.issues.some((issue) => issue.severity === "error")
  return failed ? "fail" : "pass"
}

/** 有界并发 worker pool：保序返回全部结果；limit ≥ 1。 */
export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  const runners = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      for (;;) {
        const index = next++
        if (index >= items.length) return
        await worker(items[index]!)
      }
    },
  )
  await Promise.all(runners)
}

/**
 * 六维评审有界并发运行器（要求 4: quality 维内有界并发 2-3；P0/P1 硬门先短路）。
 *
 * 执行契约:
 *   1. 按 GATE_PRIORITY_ORDER 把 keys 分门分组（consistency → anti_ai → quality）;
 *   2. 逐门顺序执行，门内 keys 以有界并发（options.concurrency，默认 3）运行;
 *   3. 每门完成后聚合裁定（任一维 fail → 门 fail），命中 T23 hardShortCircuit
 *      （P0/P1 fail）→ 后续所有低优先级门的 keys 记入 skippedKeys 不再评估;
 *      Quality(P2) fail 永不短路（CLAUDE.md 硬约束 3）;
 *   4. evaluate 抛错直接向上传播（调用方自行逐维兜底——与现行
 *      runSixDimensionReview 逐维 try/catch → buildFailedDimensionResult 同约定）。
 *
 * 纯编排零模型调用（ADR-19）：evaluate 由调用方注入。
 */
export async function runSixDimBounded<K extends SixReviewDimensionKey>(
  keys: readonly K[],
  evaluate: (key: K) => Promise<DimensionReviewResult>,
  options?: { readonly concurrency?: number },
): Promise<SixDimBoundedRunResult<K>> {
  const concurrency = Math.max(1, Math.floor(options?.concurrency ?? DEFAULT_SIX_DIM_CONCURRENCY))
  const results: Partial<Record<K, DimensionReviewResult>> = {}
  const skippedKeys: K[] = []
  let shortCircuitGate: GateKey | null = null

  for (const gate of GATE_PRIORITY_ORDER) {
    const gateKeys = keys.filter((key) => SIX_DIM_KEY_GATE[key] === gate)
    if (gateKeys.length === 0) continue
    if (shortCircuitGate !== null) {
      skippedKeys.push(...gateKeys)
      continue
    }
    const outcomes = new Map<K, DimensionReviewResult>()
    await runBounded(gateKeys, concurrency, async (key) => {
      outcomes.set(key, await evaluate(key))
    })
    for (const [key, result] of outcomes) {
      results[key] = result
    }
    const gateFailed = [...outcomes.values()].some((r) => deriveSixDimVerdict(r) === "fail")
    if (hardShortCircuit(gate, gateFailed ? "fail" : "pass")) {
      shortCircuitGate = gate
    }
  }

  return { results, skippedKeys, shortCircuitGate }
}
