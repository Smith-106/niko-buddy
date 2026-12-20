/**
 * six-dim-bounded.spec.ts — T24 六维评审有界并发短路运行器（eval 辅助模块）单测
 *
 * 承接自 `src/lib/novel/packs/quality-six-dim-pack.spec.ts`：
 *   - deriveSixDimVerdict: status error 或 error 级 issue → fail；否则 pass；
 *   - runSixDimBounded: 有界并发（并发峰值 ≤ limit）/ P0 组 fail 短路 P2 组
 *     （复用 T23 hardShortCircuit 语义）/ Quality fail 永不短路 / skippedKeys 记录。
 *
 * 执行纪律: ADR-19 零模型调用——evaluate 为测试注入的受控 stub。
 */
import { describe, expect, it } from "vitest"
import type { DimensionReviewIssue, DimensionReviewResult } from "@/lib/novel/review/dimension-review-adapter"
import {
  DEFAULT_SIX_DIM_CONCURRENCY,
  deriveSixDimVerdict,
  runSixDimBounded,
} from "./six-dim-bounded"

// ============================================================================
// Fixture
// ============================================================================

function dimResult(
  key: DimensionReviewResult["dimensionKey"],
  over: Partial<DimensionReviewResult> = {},
): DimensionReviewResult {
  return {
    dimensionKey: key,
    score: 8.5,
    status: "pass",
    summary: `${key} 摘要`,
    thinking: "",
    issues: [],
    ...over,
  }
}

function issue(over: Partial<DimensionReviewIssue> = {}): DimensionReviewIssue {
  return {
    severity: "warning",
    type: "thrill",
    dimensionKey: "thrill",
    message: "爽点未兑现",
    evidence: "",
    relatedMemory: "",
    suggestion: "",
    ...over,
  }
}

/** 受控 evaluate：可编程延迟/结果/并发观测。 */
function makeEvaluator(results: Partial<Record<string, DimensionReviewResult>>) {
  let inFlight = 0
  let peak = 0
  const order: string[] = []
  const evaluate = async (key: string): Promise<DimensionReviewResult> => {
    inFlight++
    peak = Math.max(peak, inFlight)
    await Promise.resolve()
    inFlight--
    order.push(key)
    const r = results[key]
    if (!r) throw new Error(`no fixture for ${key}`)
    return r
  }
  return { evaluate, peak: () => peak, order: () => order }
}

describe("deriveSixDimVerdict (hardShortCircuit 输入口径)", () => {
  it("status error 或 error 级 issue → fail；否则 pass", () => {
    expect(deriveSixDimVerdict(dimResult("thrill", { status: "error" }))).toBe("fail")
    expect(deriveSixDimVerdict(dimResult("thrill", { status: "pass", issues: [issue({ severity: "error" })] }))).toBe("fail")
    expect(deriveSixDimVerdict(dimResult("thrill", { status: "high", issues: [issue()] }))).toBe("pass")
    expect(deriveSixDimVerdict(dimResult("thrill"))).toBe("pass")
  })
})

describe("runSixDimBounded 有界并发 + 硬短路", () => {
  it("全 pass：六维全部评估，无 skipped，无短路", async () => {
    const results = {
      character: dimResult("character"),
      consistency: dimResult("consistency"),
      continuity: dimResult("continuity"),
      thrill: dimResult("thrill"),
      pacing: dimResult("pacing"),
      pull: dimResult("pull"),
    }
    const ev = makeEvaluator(results)
    const out = await runSixDimBounded(
      ["thrill", "consistency", "pacing", "character", "continuity", "pull"],
      ev.evaluate,
    )
    expect(Object.keys(out.results)).toHaveLength(6)
    expect(out.skippedKeys).toEqual([])
    expect(out.shortCircuitGate).toBeNull()
  })

  it("P0 组 fail → quality 组整组 skipped（复用 hardShortCircuit 语义）", async () => {
    const results = {
      character: dimResult("character", { status: "error" }), // consistency 门 fail
      consistency: dimResult("consistency"),
      continuity: dimResult("continuity"),
      thrill: dimResult("thrill"),
      pacing: dimResult("pacing"),
      pull: dimResult("pull"),
    }
    const ev = makeEvaluator(results)
    const out = await runSixDimBounded(
      ["thrill", "consistency", "pacing", "character", "continuity", "pull"],
      ev.evaluate,
    )
    expect(out.shortCircuitGate).toBe("consistency")
    expect([...out.skippedKeys].sort()).toEqual(["pacing", "pull", "thrill"].sort())
    expect(out.results["thrill"]).toBeUndefined()
    expect(out.results["character"]?.status).toBe("error")
    // P0 三维已评估，quality 三维未评估
    expect(ev.order()!.sort()).toEqual(["character", "consistency", "continuity"].sort())
  })

  it("Quality(P2) fail 永不短路（CLAUDE.md 硬约束 3）", async () => {
    const results = {
      character: dimResult("character"),
      consistency: dimResult("consistency"),
      continuity: dimResult("continuity"),
      thrill: dimResult("thrill", { status: "error" }),
      pacing: dimResult("pacing", { status: "error" }),
      pull: dimResult("pull", { status: "error" }),
    }
    const ev = makeEvaluator(results)
    const out = await runSixDimBounded(
      ["thrill", "consistency", "pacing", "character", "continuity", "pull"],
      ev.evaluate,
    )
    expect(out.shortCircuitGate).toBeNull()
    expect(out.skippedKeys).toEqual([])
    expect(Object.keys(out.results)).toHaveLength(6)
  })

  it("有界并发：并发峰值 ≤ limit（默认 3 与显式 2 两档）", async () => {
    const keys = ["thrill", "consistency", "pacing", "character", "continuity", "pull"] as const
    const mkResults = (): Partial<Record<string, DimensionReviewResult>> => ({
      character: dimResult("character"),
      consistency: dimResult("consistency"),
      continuity: dimResult("continuity"),
      thrill: dimResult("thrill"),
      pacing: dimResult("pacing"),
      pull: dimResult("pull"),
    })
    const evDefault = makeEvaluator(mkResults())
    const outDefault = await runSixDimBounded(keys, evDefault.evaluate)
    expect(DEFAULT_SIX_DIM_CONCURRENCY).toBe(3)
    expect(evDefault.peak()).toBeLessThanOrEqual(3)

    const evTwo = makeEvaluator(mkResults())
    await runSixDimBounded(keys, evTwo.evaluate, { concurrency: 2 })
    expect(evTwo.peak()).toBeLessThanOrEqual(2)

    // 全 pass 输出不受并发档位影响（保序语义由 results map 承载）
    expect(Object.keys(outDefault.results)).toHaveLength(6)
  })

  it("单门子集运行：只传 quality 键时不触发跨门行为", async () => {
    const ev = makeEvaluator({
      thrill: dimResult("thrill", { status: "error" }),
      pull: dimResult("pull"),
    })
    const out = await runSixDimBounded(["thrill", "pull"], ev.evaluate)
    expect(out.shortCircuitGate).toBeNull()
    expect(out.skippedKeys).toEqual([])
    expect(out.results["thrill"]?.status).toBe("error")
  })
})
