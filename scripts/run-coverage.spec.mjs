import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  CONSENSUS_FLOOR_THRESHOLDS,
  SERIAL_SCAN_SPECS,
  TARGET_THRESHOLDS,
  buildCoverageSteps,
  computeCoverageGapTelemetry,
  evaluateSummaryOutcome,
  extractCoverageMetrics,
  main as runCoverageMain,
  parseRunCoverageArgs,
  validateCoverageRatchet,
  writeCoverageBaseline,
} from "./run-coverage.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function makeSummary(metrics) {
  return {
    total: {
      statements: { total: 1000, covered: Math.round(metrics.statements * 10), pct: metrics.statements },
      branches: { total: 1000, covered: Math.round(metrics.branches * 10), pct: metrics.branches },
      functions: { total: 1000, covered: Math.round(metrics.functions * 10), pct: metrics.functions },
      lines: { total: 1000, covered: Math.round(metrics.lines * 10), pct: metrics.lines },
    },
  }
}

describe("run-coverage: buildCoverageSteps & threshold sync", () => {
  it("builds 4 vitest steps isolating graph-view and script scan specs and enforcing thresholds only on merge", () => {
    const steps = buildCoverageSteps()
    expect(steps).toHaveLength(4)

    const [mainStep, graphViewStep, scriptsScanStep, mergeStep] = steps

    expect(mainStep).toContain("run")
    expect(mainStep).toContain("--exclude=**/graph-view.spec.tsx")
    for (const spec of SERIAL_SCAN_SPECS) {
      expect(mainStep).toContain(`--exclude=${spec}`)
    }
    expect(mainStep).toContain("--coverage")
    expect(mainStep).toContain("--reporter=blob")

    expect(graphViewStep).toContain("src/components/graph/graph-view.spec.tsx")
    expect(graphViewStep).toContain("--no-file-parallelism")
    expect(graphViewStep).toContain("--coverage")
    expect(graphViewStep).toContain("--reporter=blob")

    for (const spec of SERIAL_SCAN_SPECS) {
      expect(scriptsScanStep).toContain(spec)
    }
    expect(scriptsScanStep).toContain("--no-file-parallelism")
    expect(scriptsScanStep).toContain("--coverage")
    expect(scriptsScanStep).toContain("--reporter=blob")

    expect(mergeStep).toContain("--merge-reports")
    expect(mergeStep).toContain("--coverage")
    expect(mergeStep.some((arg) => arg.includes("thresholds"))).toBe(false)
  })

  it("keeps TARGET_THRESHOLDS strictly synced with vite.config.ts thresholds", () => {
    const viteConfig = readFileSync(join(ROOT, "vite.config.ts"), "utf8")
    const match = viteConfig.match(
      /thresholds:\s*\{[\s\S]*?statements:\s*([0-9.]+)[\s\S]*?branches:\s*([0-9.]+)[\s\S]*?functions:\s*([0-9.]+)[\s\S]*?lines:\s*([0-9.]+)/,
    )
    expect(match).not.toBeNull()
    expect(TARGET_THRESHOLDS).toEqual({
      statements: Number(match[1]),
      branches: Number(match[2]),
      functions: Number(match[3]),
      lines: Number(match[4]),
    })
  })
})

describe("run-coverage: validateCoverageRatchet & extractCoverageMetrics", () => {
  const baseline = { statements: 96.15, branches: 90.64, functions: 97.5, lines: 97.05 }

  it("passes with meetsTarget=true when all dimensions meet TARGET_THRESHOLDS", () => {
    const res = validateCoverageRatchet(makeSummary(TARGET_THRESHOLDS).total, baseline)
    expect(res.ok).toBe(true)
    expect(res.meetsTarget).toBe(true)
    expect(res.details).toHaveLength(0)
    expect(res.improved).toHaveLength(4)
  })

  it("passes with meetsTarget=false when actual matches baseline", () => {
    const res = validateCoverageRatchet(makeSummary(baseline).total, baseline)
    expect(res.ok).toBe(true)
    expect(res.meetsTarget).toBe(false)
    expect(res.details).toHaveLength(0)
    expect(res.improved).toHaveLength(0)
  })

  it("records improved hints when any dimension rises above baseline", () => {
    const actual = { ...baseline, lines: 97.2 }
    const res = validateCoverageRatchet(makeSummary(actual).total, baseline)
    expect(res.ok).toBe(true)
    expect(res.meetsTarget).toBe(false)
    expect(res.improved).toHaveLength(1)
    expect(res.improved[0]).toContain("lines")
  })

  it("rejects regression when any dimension drops below baseline", () => {
    const regressed = { ...baseline, branches: 90.63 }
    const res = validateCoverageRatchet(makeSummary(regressed).total, baseline)
    expect(res.ok).toBe(false)
    expect(res.details.some((d) => d.includes("branches") && d.includes("回退"))).toBe(true)
  })

  it("rejects dropping below the 58-C consensus floor even if baseline was lowered", () => {
    const lowBaseline = { ...CONSENSUS_FLOOR_THRESHOLDS, branches: 70 }
    const actual = { ...CONSENSUS_FLOOR_THRESHOLDS, branches: 74.9 }
    const res = validateCoverageRatchet(makeSummary(actual).total, lowBaseline)
    expect(res.ok).toBe(false)
    expect(res.details.some((d) => d.includes("branches") && d.includes("共识地板"))).toBe(true)
  })

  it("fails closed on missing or invalid fields", () => {
    expect(extractCoverageMetrics(null)).toBeNull()
    expect(extractCoverageMetrics({ statements: { pct: 99 } })).toBeNull()
    const res = validateCoverageRatchet({ statements: { pct: "bad" } }, baseline)
    expect(res.ok).toBe(false)
    expect(res.meetsTarget).toBe(false)
    expect(res.details.length).toBeGreaterThanOrEqual(4)
  })
})

describe("run-coverage: writeCoverageBaseline & CLI fail-closed", () => {
  it("writes initial baseline, allows tightening on rise, and refuses regression without overwriting", () => {
    const dir = mkdtempSync(join(tmpdir(), "cov-ratchet-"))
    try {
      const summaryPath = join(dir, "coverage-summary.json")
      const baselinePath = join(dir, "baseline.json")

      const initial = { statements: 96.15, branches: 90.64, functions: 97.5, lines: 97.05 }
      writeFileSync(summaryPath, JSON.stringify(makeSummary(initial)), "utf8")
      const first = writeCoverageBaseline({ summaryPath, baselinePath, rootDir: dir })
      expect(first.ok).toBe(true)
      expect(JSON.parse(readFileSync(baselinePath, "utf8")).branches).toBe(90.64)

      const improved = { ...initial, branches: 91.1 }
      writeFileSync(summaryPath, JSON.stringify(makeSummary(improved)), "utf8")
      const second = writeCoverageBaseline({ summaryPath, baselinePath, rootDir: dir })
      expect(second.ok).toBe(true)
      expect(JSON.parse(readFileSync(baselinePath, "utf8")).branches).toBe(91.1)

      const regressed = { ...improved, branches: 90.9 }
      writeFileSync(summaryPath, JSON.stringify(makeSummary(regressed)), "utf8")
      const third = writeCoverageBaseline({ summaryPath, baselinePath, rootDir: dir })
      expect(third.ok).toBe(false)
      expect(JSON.parse(readFileSync(baselinePath, "utf8")).branches).toBe(91.1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("parses CLI flags and fails closed immediately when baseline file is missing", () => {
    expect(parseRunCoverageArgs(["--baseline", "a.json", "--write-baseline", "--from-summary=s.json"])).toEqual({
      baselinePath: "a.json",
      writeBaseline: true,
      fromSummaryPath: "s.json",
      strictTarget: false,
      error: null,
    })
    expect(parseRunCoverageArgs(["--strict-target", "--write-baseline"]).error).toContain("不能同时使用")
    expect(parseRunCoverageArgs(["--from-summary=s.json"]).error).toContain("需配合")

    const missing = join(tmpdir(), "nonexistent-coverage-baseline-xyz.json")
    const origError = console.error
    console.error = () => {}
    try {
      expect(runCoverageMain(["--baseline", missing], ROOT)).toBe(1)
    } finally {
      console.error = origError
    }
  })

  it("evaluates offline --from-summary with --strict-target and --baseline plus gap telemetry", () => {
    const dir = mkdtempSync(join(tmpdir(), "cov-strict-"))
    const logs = []
    const errors = []
    const warns = []
    const origLog = console.log
    const origError = console.error
    const origWarn = console.warn
    console.log = (msg) => logs.push(String(msg))
    console.error = (msg) => errors.push(String(msg))
    console.warn = (msg) => warns.push(String(msg))
    try {
      const summaryPath = join(dir, "summary.json")
      const baselinePath = join(dir, "baseline.json")
      const belowTarget = { statements: 96.6, branches: 91.4, functions: 97.8, lines: 97.5 }
      writeFileSync(summaryPath, JSON.stringify(makeSummary(belowTarget)), "utf8")
      writeFileSync(baselinePath, JSON.stringify(belowTarget), "utf8")

      const gaps = computeCoverageGapTelemetry(makeSummary(belowTarget).total)
      expect(gaps).toHaveLength(4)
      expect(gaps[0]).toMatchObject({ key: "statements", deltaPct: -3.3, uncoveredToTarget: 33 })

      expect(runCoverageMain(["--strict-target", "--from-summary", summaryPath], dir)).toBe(1)
      expect(logs.some((m) => m.includes("delta_to_target"))).toBe(true)
      expect(errors.some((m) => m.includes("未达到严格目标阈值: branches"))).toBe(true)

      expect(runCoverageMain(["--baseline", baselinePath, "--from-summary", summaryPath], dir)).toBe(0)
      expect(warns.some((m) => m.includes("below target thresholds"))).toBe(true)

      writeFileSync(summaryPath, JSON.stringify(makeSummary(TARGET_THRESHOLDS)), "utf8")
      expect(runCoverageMain(["--strict-target", "--from-summary", summaryPath], dir)).toBe(0)
      expect(logs.some((m) => m.includes("PASS: meets full target thresholds"))).toBe(true)
    } finally {
      console.log = origLog
      console.error = origError
      console.warn = origWarn
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fails closed unconditionally when mergeStatus !== 0 even if coverage is below target (#203.4)", () => {
    const errors = []
    const origError = console.error
    console.error = (msg) => errors.push(String(msg))
    try {
      const belowTarget = { statements: 96.6, branches: 91.4, functions: 97.8, lines: 97.5 }
      const exitCode = evaluateSummaryOutcome({
        parsedSummary: makeSummary(belowTarget),
        loadedBaseline: belowTarget,
        strictTarget: false,
        mergeStatus: 137,
      })
      expect(exitCode).toBe(137)
      expect(errors.some((e) => e.includes("137") && e.includes("fail-closed"))).toBe(true)

      const zeroSteps = buildCoverageSteps({ zeroMergeThresholds: true })
      expect(zeroSteps[3]).toContain("--coverage.thresholds.statements=0")
    } finally {
      console.error = origError
    }
  })
})
