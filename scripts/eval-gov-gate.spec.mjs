import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  evaluateVerifyAdapterContract,
  probeRetrievalAdapter,
  runEvalGovGate,
} from "./eval-gov-gate.mjs"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, "..")
const GATE_SCRIPT = join(SCRIPT_DIR, "eval-gov-gate.mjs")
const REAL_SEED_PATH = join(REPO_ROOT, "docs", "p0", "gov-seed", "gov-seed-v1.jsonl")

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "eval-gov-gate-spec-"))
}

describe("eval-gov-gate --verify-adapter", () => {
  it("passes on Node 24 with real 110 seed cases and kb-routing-pure adapter (exit 0)", () => {
    const tmpDir = makeTempDir()
    try {
      const reportDir = join(tmpDir, "reports")
      const res = spawnSync(
        process.execPath,
        [GATE_SCRIPT, "--report-dir", reportDir, "--verify-adapter"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(res.stderr).not.toContain("ERR_IMPORT_ATTRIBUTE_MISSING")
      expect(res.status).toBe(0)
      expect(res.stdout).toContain("retrieval_adapter_available: true")
      expect(res.stdout).toContain("mode=kb-routing-pure")
      expect(res.stdout).toContain("retrieved=110/110")
      expect(res.stdout).toContain("errors=0")
      expect(res.stdout).toContain("verify_adapter_mode: true（contract_ok=true）")
      expect(res.stdout).toContain("- seed_status: ready")
      expect(res.stdout).toContain("- verdict: BLOCKED (metric-unavailable)")
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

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
  })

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
  })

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
  })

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

      expect(
        evaluateVerifyAdapterContract({
          seedStatus: "ready",
          adapterAvailable: true,
          retrievalErrorCount: 0,
          retrievedCount: 109,
          expectedCaseCount: 110,
          verdict: { verdict: "BLOCKED", reason: "metric-unavailable" },
        }),
      ).toEqual({ ok: false, failures: ["retrievedCount=109/110"] })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("preserves honest BLOCKED cold-start exit 0 behavior when --verify-adapter is omitted", () => {
    const tmpDir = makeTempDir()
    try {
      // 1) 真实种子冷启动仍报告 BLOCKED(metric-unavailable) 并退出 0
      const readyRes = spawnSync(
        process.execPath,
        [GATE_SCRIPT, "--report-dir", join(tmpDir, "reports-ready")],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(readyRes.status).toBe(0)
      expect(readyRes.stdout).toContain("verify_adapter_mode: false")
      expect(readyRes.stdout).toContain("- verdict: BLOCKED (metric-unavailable)")

      // 2) 未就绪种子无 --verify-adapter 时继续诚实 BLOCKED 并退出 0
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

      // 3) adapter 不可用且无 --verify-adapter 时同样保持 exit 0 + BLOCKED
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
  })
})
