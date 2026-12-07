import { describe, expect, it } from "vitest"
import { evaluatePerfBenchAgainstBaseline, parsePerfArgs, percentile } from "./bench-perf-node.mjs"

describe("bench-perf-node helpers (R5-A06)", () => {
  it("parsePerfArgs 解析迭代数、乘数、基线与帮助/非法参数", () => {
    const def = parsePerfArgs([])
    expect(def.iterations).toBe(5)
    expect(def.updateBaseline).toBe(false)
    expect(def.badArg).toBe(false)

    const custom = parsePerfArgs(["--iterations", "3", "--multiplier", "1.5", "--update-baseline"])
    expect(custom.iterations).toBe(3)
    expect(custom.multiplier).toBe(1.5)
    expect(custom.updateBaseline).toBe(true)
    expect(custom.badArg).toBe(false)

    const bad = parsePerfArgs(["--unknown-flag"])
    expect(bad.help).toBe(true)
    expect(bad.badArg).toBe(true)
  })

  it("percentile 按最近秩正确计算 p50 与 p95", () => {
    expect(percentile([], 0.95)).toBe(0)
    expect(percentile([10, 50, 20, 40, 30], 0.5)).toBe(30)
    expect(percentile([10, 50, 20, 40, 30], 0.95)).toBe(50)
  })

  it("evaluatePerfBenchAgainstBaseline 在超阈值与缺失基线时 fail-loud，支持乘数放宽", () => {
    const results = [
      { name: "bench_a", p95Ms: 120, heapDeltaMb: 2.5 },
      { name: "bench_b", p95Ms: 80, heapDeltaMb: 1.0 },
    ]

    const pass = evaluatePerfBenchAgainstBaseline(
      results,
      { benchmarks: { bench_a: { maxP95Ms: 150 }, bench_b: { maxP95Ms: 100 } } },
      1.0,
    )
    expect(pass.ok).toBe(true)
    expect(pass.failures).toEqual([])

    const failThreshold = evaluatePerfBenchAgainstBaseline(
      results,
      { benchmarks: { bench_a: { maxP95Ms: 100 }, bench_b: { maxP95Ms: 100 } } },
      1.0,
    )
    expect(failThreshold.ok).toBe(false)
    expect(failThreshold.failures[0]).toContain("bench_a: p95=120ms > maxP95Ms=100ms")

    const passWithMult = evaluatePerfBenchAgainstBaseline(
      results,
      { benchmarks: { bench_a: { maxP95Ms: 100 }, bench_b: { maxP95Ms: 100 } } },
      1.5,
    )
    expect(passWithMult.ok).toBe(true)

    const missing = evaluatePerfBenchAgainstBaseline(
      results,
      { benchmarks: { bench_a: { maxP95Ms: 200 } } },
      1.0,
    )
    expect(missing.ok).toBe(false)
    expect(missing.failures).toEqual(["missing-baseline-threshold:bench_b"])
  })
})
