import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  evaluateConsistencyGate,
  evaluateVerifyAdapterContract,
  probeRetrievalAdapter,
  runEvalGovGate,
} from "./eval-gov-gate.mjs"
import { buildCanonPool } from "./eval-gov-metrics.mjs"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, "..")
const GATE_SCRIPT = join(SCRIPT_DIR, "eval-gov-gate.mjs")
const REAL_SEED_PATH = join(REPO_ROOT, "docs", "p0", "gov-seed", "gov-seed-v1.jsonl")
const REAL_BASELINE_PATH = join(REPO_ROOT, "docs", "p0", "gov-seed", "eval-gov-baseline.json")

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "eval-gov-gate-spec-"))
}

describe("eval-gov-gate --verify-adapter", () => {
  it("fails under --verify-adapter on real 110 seed cases when --baseline is omitted (honest FAIL)", () => {
    const tmpDir = makeTempDir()
    try {
      const reportDir = join(tmpDir, "reports")
      const res = spawnSync(
        process.execPath,
        [GATE_SCRIPT, "--raw", "--report-dir", reportDir, "--verify-adapter"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(res.stderr).not.toContain("ERR_IMPORT_ATTRIBUTE_MISSING")
      expect(res.status).toBe(1)
      expect(res.stdout).toContain("retrieved=110/110")
      expect(res.stdout).toContain("- verdict: FAIL")
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 60_000)

  it("fails closed under --verify-adapter on real 110 seed cases even when --baseline is provided (never downgrades FAIL to WARN exit 0)", () => {
    const tmpDir = makeTempDir()
    try {
      const reportDir = join(tmpDir, "reports")
      const res = spawnSync(
        process.execPath,
        [
          GATE_SCRIPT,
          "--raw",
          "--report-dir",
          reportDir,
          "--verify-adapter",
          "--baseline",
          REAL_BASELINE_PATH,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(res.stderr).not.toContain("ERR_IMPORT_ATTRIBUTE_MISSING")
      expect(res.status).toBe(1)
      expect(res.stdout).toContain("retrieval_adapter_available: true")
      expect(res.stdout).toContain("mode=dual-track-pure-orchestration")
      expect(res.stdout).toContain("retrieved=110/110")
      expect(res.stdout).toContain("errors=0")
      expect(res.stdout).toContain("verify_adapter_mode: true（contract_ok=false")
      expect(res.stdout).toContain("- seed_status: ready")
      expect(res.stdout).toContain("- verdict: FAIL")
      expect(res.stdout).toContain("below EVAL_GATE thresholds; non-regressed vs baseline")
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 60_000)

  it("exits 1 under --verify-adapter when seedSet.status !== 'ready'", () => {
    const tmpDir = makeTempDir()
    try {
      const firstLine = readFileSync(REAL_SEED_PATH, "utf8").split(/\r?\n/).find((l) => l.trim() !== "")
      expect(firstLine).toBeTruthy()
      const insufficientSeed = join(tmpDir, "insufficient.jsonl")
      writeFileSync(insufficientSeed, `${firstLine}\n`, "utf8")

      const res = spawnSync(
        process.execPath,
        [GATE_SCRIPT, "--seed", insufficientSeed, "--report-dir", join(tmpDir, "reports"), "--verify-adapter"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(res.status).toBe(1)
      expect(res.stderr).toContain("seedSet.status=insufficient")
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 60_000)

  it("exits 1 under --verify-adapter when adapter.available !== true", async () => {
    const tmpDir = makeTempDir()
    try {
      const missingView = join(tmpDir, "missing-view.json")
      const probed = await probeRetrievalAdapter({ kbViewPath: missingView })
      expect(probed.available).toBe(false)

      const res = spawnSync(
        process.execPath,
        [GATE_SCRIPT, "--kb-view", missingView, "--report-dir", join(tmpDir, "reports"), "--verify-adapter"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(res.status).toBe(1)
      expect(res.stdout).toContain("retrieval_adapter_available: false")
      expect(res.stderr).toContain("adapter.available=false")
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 60_000)

  it("exits 1 under --verify-adapter when retrievalErrorCount > 0", () => {
    const tmpDir = makeTempDir()
    try {
      const brokenView = join(tmpDir, "broken-view.json")
      writeFileSync(
        brokenView,
        JSON.stringify({
          builtFrom: "",
          routing: { agent: { draft: ["tech"] } },
          collectionCounts: {},
        }),
        "utf8",
      )

      const res = spawnSync(
        process.execPath,
        [GATE_SCRIPT, "--kb-view", brokenView, "--report-dir", join(tmpDir, "reports"), "--verify-adapter"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(res.status).toBe(1)
      expect(res.stdout).toContain("retrieval_adapter_available: true")
      expect(res.stdout).toContain("errors=110")
      expect(res.stderr).toContain("retrievalErrorCount=110")
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 60_000)

  it("exits 1 under --verify-adapter when retrievedCount !== seedSet.cases.length (even with 0 errors)", async () => {
    const tmpDir = makeTempDir()
    try {
      let seen = 0
      const result = await runEvalGovGate(
        ["--report-dir", join(tmpDir, "reports"), "--verify-adapter"],
        {
          adapter: {
            available: true,
            reason: null,
            mode: "stub-partial",
            retrieve: () => ({ kbReferences: [], routed: { collections: [], gaps: [], blocked: [] } }),
          },
          shadow: {
            async runOne() {
              seen += 1
              if (seen === 1) return { status: "retrieval_skipped" }
              return { status: "retrieved", result: { kbReferences: [] } }
            },
          },
        },
      )

      expect(result.seedSet.status).toBe("ready")
      expect(result.adapter.available).toBe(true)
      expect(result.retrievalErrorCount).toBe(0)
      expect(result.retrievedCount).toBe(result.seedSet.cases.length - 1)
      expect(result.exitCode).toBe(1)
      expect(result.adapterVerification.failures).toContain(
        `retrievedCount=${result.seedSet.cases.length - 1}/${result.seedSet.cases.length}`,
      )

      const contractRes = evaluateVerifyAdapterContract({
        seedStatus: "ready",
        adapterAvailable: true,
        retrievalErrorCount: 0,
        retrievedCount: 109,
        expectedCaseCount: 110,
        verdict: {
          verdict: "BLOCKED",
          reason: "metric-unavailable",
          unavailableMetrics: ["atmosphereScore"],
        },
        allowUncalibratedAtmosphere: true,
      })
      expect(contractRes.ok).toBe(false)
      expect(contractRes.failures).toEqual(["retrievedCount=109/110"])
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 60_000)

  it("rejects BLOCKED by default and allows only atmosphereScore-unavailable with flag", () => {
    const blockedAtmosOnly = {
      verdict: "BLOCKED",
      reason: "metric-unavailable",
      unavailableMetrics: ["atmosphereScore"],
    }
    const denied = evaluateVerifyAdapterContract({
      seedStatus: "ready",
      adapterAvailable: true,
      retrievalErrorCount: 0,
      retrievedCount: 110,
      expectedCaseCount: 110,
      verdict: blockedAtmosOnly,
      allowUncalibratedAtmosphere: false,
    })
    expect(denied.ok).toBe(false)
    expect(denied.failures[0]).toContain("verdict=BLOCKED")

    const allowed = evaluateVerifyAdapterContract({
      seedStatus: "ready",
      adapterAvailable: true,
      retrievalErrorCount: 0,
      retrievedCount: 110,
      expectedCaseCount: 110,
      verdict: blockedAtmosOnly,
      allowUncalibratedAtmosphere: true,
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.warning).toContain("--allow-uncalibrated-atmosphere")

    const deniedMultiNull = evaluateVerifyAdapterContract({
      seedStatus: "ready",
      adapterAvailable: true,
      retrievalErrorCount: 0,
      retrievedCount: 110,
      expectedCaseCount: 110,
      verdict: {
        verdict: "BLOCKED",
        reason: "metric-unavailable",
        unavailableMetrics: ["obligationCoverage", "atmosphereScore"],
      },
      allowUncalibratedAtmosphere: true,
    })
    expect(deniedMultiNull.ok).toBe(false)
  })

  it("fails closed on verdict=FAIL both with and without baseline and refuses degraded --update-baseline", async () => {
    const failNoBaseline = evaluateVerifyAdapterContract({
      seedStatus: "ready",
      adapterAvailable: true,
      retrievalErrorCount: 0,
      retrievedCount: 110,
      expectedCaseCount: 110,
      verdict: { verdict: "FAIL", reason: "obligation_coverage=0.58 ≤ 0.95" },
      criteria: { canonViolationRate: 0.5, obligationCoverage: 0.6, atmosphereScore: null },
    })
    expect(failNoBaseline.ok).toBe(false)

    const failAtBaseline = evaluateVerifyAdapterContract({
      seedStatus: "ready",
      adapterAvailable: true,
      retrievalErrorCount: 0,
      retrievedCount: 110,
      expectedCaseCount: 110,
      verdict: { verdict: "FAIL", reason: "below threshold" },
      baseline: { obligationCoverage: 0.5862, canonViolationRate: 0.8929 },
      criteria: { canonViolationRate: 0.892857, obligationCoverage: 0.586207, atmosphereScore: null },
    })
    expect(failAtBaseline.ok).toBe(false)
    expect(failAtBaseline.failures[0]).toContain("below EVAL_GATE thresholds; non-regressed vs baseline")

    const failRegressed = evaluateVerifyAdapterContract({
      seedStatus: "ready",
      adapterAvailable: true,
      retrievalErrorCount: 0,
      retrievedCount: 110,
      expectedCaseCount: 110,
      verdict: { verdict: "FAIL", reason: "below threshold" },
      baseline: { obligationCoverage: 0.65, canonViolationRate: 0.8 },
      criteria: { canonViolationRate: 0.89, obligationCoverage: 0.58, atmosphereScore: null },
    })
    expect(failRegressed.ok).toBe(false)
    expect(failRegressed.failures[0]).toContain("regression vs baseline")

    const tmpDir = makeTempDir()
    try {
      const degradedBaselinePath = join(tmpDir, "baseline.json")
      writeFileSync(
        degradedBaselinePath,
        JSON.stringify({ k: 8, obligationCoverage: 0.9, canonViolationRate: 0.1 }),
        "utf8",
      )
      const stubOverrides = {
        adapter: {
          available: true,
          reason: null,
          mode: "stub",
          retrieve: () => ({ kbReferences: [], routed: { collections: [], gaps: [], blocked: [] } }),
        },
        shadow: {
          async runOne() {
            return { status: "retrieved", result: { kbReferences: [], routed: { collections: [], gaps: [], blocked: [] } } }
          },
        },
        pool: buildCanonPool([]),
      }
      const realBaselineCopy = join(tmpDir, "strict-baseline.json")
      writeFileSync(
        realBaselineCopy,
        JSON.stringify({ k: 8, obligationCoverage: 0.9, canonViolationRate: 0.1 }),
        "utf8",
      )
      const res = await runEvalGovGate(
        ["--raw", "--report-dir", join(tmpDir, "reports"), "--baseline", realBaselineCopy, "--update-baseline"],
        {
          ...stubOverrides,
          pool: buildCanonPool(
            readFileSync(join(REPO_ROOT, "eval-harness", "novel-eval", "fixtures", "cases.jsonl"), "utf8").split(/\r?\n/),
          ),
        },
      )
      expect(res.exitCode).toBe(1)
      expect(res.updateBaselineError).toContain("refused --update-baseline")
      expect(JSON.parse(readFileSync(realBaselineCopy, "utf8")).obligationCoverage).toBe(0.9)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 60_000)

  it("preserves honest BLOCKED cold-start exit 0 behavior when --verify-adapter is omitted", () => {
    const tmpDir = makeTempDir()
    try {
      // 1) 未就绪种子无 --verify-adapter 时继续诚实 BLOCKED 并退出 0
      const firstLine = readFileSync(REAL_SEED_PATH, "utf8").split(/\r?\n/).find((l) => l.trim() !== "")
      const insufficientSeed = join(tmpDir, "insufficient.jsonl")
      writeFileSync(insufficientSeed, `${firstLine}\n`, "utf8")
      const coldRes = spawnSync(
        process.execPath,
        [GATE_SCRIPT, "--seed", insufficientSeed, "--report-dir", join(tmpDir, "reports-cold")],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(coldRes.status).toBe(0)
      expect(coldRes.stdout).toContain("- verdict: BLOCKED (seed-insufficient")

      // 2) adapter 不可用且无 --verify-adapter 时同样保持 exit 0 + BLOCKED
      const brokenRes = spawnSync(
        process.execPath,
        [GATE_SCRIPT, "--kb-view", join(tmpDir, "missing.json"), "--report-dir", join(tmpDir, "reports-broken")],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(brokenRes.status).toBe(0)
      expect(brokenRes.stdout).toContain("retrieval_adapter_available: false")
      expect(brokenRes.stdout).toContain("- verdict: BLOCKED (metric-unavailable)")
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 60_000)

  it("W19 (R5-A02): 默认 scoped-channel-a 校准体裁与全部 110 例实测 PASS（unmeasured_count=0），缺失语料 fail-closed BLOCKED", () => {
    const tmpDir = makeTempDir()
    try {
      const passRes = spawnSync(
        process.execPath,
        [GATE_SCRIPT, "--report-dir", join(tmpDir, "reports-pass"), "--verify-adapter"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(passRes.status).toBe(0)
      expect(passRes.stdout).toContain("- eval_mode: scoped-channel-a")
      expect(passRes.stdout).toContain("mode=dual-track-pure-orchestration")
      expect(passRes.stdout).toContain("- strict_base_bm25_coverage: 0.8833 (53/60)")
      expect(passRes.stdout).toContain("- lexical_only_chapter_boost_coverage: 0.9 (54/60)")
      expect(passRes.stdout).toContain("- zero_char_overlap_seed_cases:")
      expect(passRes.stdout).toContain("- atmosphere_calibration: available=true")
      expect(passRes.stdout).toContain("- canon_violation_rate: 0")
      expect(passRes.stdout).toContain("- unmeasured_count: 0")
      expect(passRes.stdout).toContain("- verdict: PASS")
      expect(passRes.stdout).toContain('"P-1":1,"P-2":1,"P-3":1,"P-4":1,"P-5":1,"P-6":1')

      // fail-closed：种子语料缺失时 atmosphereScore 返回 null，--verify-adapter 必须拒绝（exit 1），仅传 --allow-uncalibrated-atmosphere 才放行
      const missingCorpus = join(tmpDir, "missing-corpus.json")
      const blockedRes = spawnSync(
        process.execPath,
        [
          GATE_SCRIPT,
          "--report-dir",
          join(tmpDir, "reports-blocked"),
          "--seed-corpus",
          missingCorpus,
          "--verify-adapter",
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(blockedRes.status).toBe(1)
      expect(blockedRes.stdout).toContain("- verdict: BLOCKED (metric-unavailable)")
      expect(blockedRes.stdout).toContain("failures=verdict=BLOCKED(metric-unavailable:atmosphereScore)")

      const allowedBlocked = spawnSync(
        process.execPath,
        [
          GATE_SCRIPT,
          "--report-dir",
          join(tmpDir, "reports-blocked-ok"),
          "--seed-corpus",
          missingCorpus,
          "--verify-adapter",
          "--allow-uncalibrated-atmosphere",
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(allowedBlocked.status).toBe(0)
      expect(allowedBlocked.stdout).toContain("WARN: retrieval verdict=BLOCKED (metric-unavailable: atmosphereScore)")
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 60_000)

  it("SLIM-20: evaluateConsistencyGate 真实校验 canonViolationRate/obligationCoverage，拒绝 null===null 与 BLOCKED/退化假绿", () => {
    // 1. 合法通过值 → consistencyNoRegression=true 且数值真实派生（非 null）
    const passed = evaluateConsistencyGate({
      criteria: { canonViolationRate: 0, obligationCoverage: 0.98, atmosphereScore: 0.85 },
      baseline: { canonViolationRate: 0.01, obligationCoverage: 0.95 },
      verdict: { verdict: "PASS" },
    })
    expect(passed.consistencyNoRegression).toBe(true)
    expect(passed.qualityGain).toBe(true)
    expect(passed.experimentMetrics).toEqual({ consistency: 1, quality: 0.98 })
    expect(passed.baselineMetrics).toEqual({ consistency: 0.99, quality: 0.95 })

    // 2. 缺失/null 指标（旧版 null === null 假绿场景）→ 必须拦截为 false
    const nullBlocked = evaluateConsistencyGate({
      criteria: { canonViolationRate: null, obligationCoverage: null, atmosphereScore: null },
      baseline: null,
      verdict: { verdict: "BLOCKED", reason: "metric-unavailable" },
    })
    expect(nullBlocked.consistencyNoRegression).toBe(false)
    expect(nullBlocked.qualityGain).toBe(false)
    expect(nullBlocked.experimentMetrics).toEqual({ consistency: null, quality: null })
    expect(nullBlocked.baselineMetrics).toEqual({ consistency: null, quality: null })

    // 3. 即使 verdict=PASS，若 canonViolationRate 缺失也不得放行
    const nullEvenIfPass = evaluateConsistencyGate({
      criteria: { canonViolationRate: null, obligationCoverage: 0.98, atmosphereScore: 0.9 },
      baseline: null,
      verdict: { verdict: "PASS" },
    })
    expect(nullEvenIfPass.consistencyNoRegression).toBe(false)

    // 4. 相对基线退化（违例率上升 → 一致性下降）→ 拦截为 false
    const regressed = evaluateConsistencyGate({
      criteria: { canonViolationRate: 0.008, obligationCoverage: 0.98, atmosphereScore: 0.9 },
      baseline: { canonViolationRate: 0.002, obligationCoverage: 0.95 },
      verdict: { verdict: "PASS" },
    })
    expect(regressed.consistencyNoRegression).toBe(false)

    // 5. verdict=FAIL → 拦截为 false
    const failed = evaluateConsistencyGate({
      criteria: { canonViolationRate: 0.2, obligationCoverage: 0.6, atmosphereScore: 0.8 },
      baseline: null,
      verdict: { verdict: "FAIL", reason: "below threshold" },
    })
    expect(failed.consistencyNoRegression).toBe(false)
    expect(failed.qualityGain).toBe(false)
  })

  it("STD-B-002: evaluateConsistencyGate 先比较原始未舍入数值，<5e-5 微小退化不被 toFixed(4) 掩盖", () => {
    // 两者四舍五入到 4 位小数均为 1，但原始退化 3e-5 > BASELINE_EPSILON(1e-9)，必须判为退化
    const microRegression = evaluateConsistencyGate({
      criteria: { canonViolationRate: 0.00004, obligationCoverage: 0.98, atmosphereScore: 0.9 },
      baseline: { canonViolationRate: 0.00001, obligationCoverage: 0.95 },
      verdict: { verdict: "PASS" },
    })
    expect(microRegression.experimentMetrics.consistency).toBe(1)
    expect(microRegression.baselineMetrics.consistency).toBe(1)
    expect(microRegression.consistencyNoRegression).toBe(false)

    // <1e-9 的浮点抖动允许通过
    const withinEpsilon = evaluateConsistencyGate({
      criteria: { canonViolationRate: 0.00001 + 1e-12, obligationCoverage: 0.98, atmosphereScore: 0.9 },
      baseline: { canonViolationRate: 0.00001, obligationCoverage: 0.95 },
      verdict: { verdict: "PASS" },
    })
    expect(withinEpsilon.consistencyNoRegression).toBe(true)
  })
})
