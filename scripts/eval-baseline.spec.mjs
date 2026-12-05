import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { aggregateLayer, contextPackToAssembledView } from "./eval-baseline.mjs"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, "..")
const BASELINE_SCRIPT = join(SCRIPT_DIR, "eval-baseline.mjs")

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "eval-baseline-spec-"))
}

describe("eval-baseline.mjs", () => {
  it("exits 0 with skipped-real (no pack-dir) and clear stderr warning when source=real without --pack-dir", () => {
    const tmpDir = makeTempDir()
    try {
      writeFileSync(
        join(tmpDir, "manifest.json"),
        JSON.stringify({ version: "1.0.0", totalCases: 1, source: "real", scenarios: ["canon_retrieval"] }),
        "utf8",
      )
      const res = spawnSync(
        process.execPath,
        [BASELINE_SCRIPT, "--fixtures", tmpDir],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(res.status).toBe(0)
      expect(res.stderr).toContain("skipped-real (no pack-dir)")
      expect(res.stderr).not.toContain("REAL_LLM")
      const report = JSON.parse(res.stdout)
      expect(report.status).toBe("SKIPPED")
      expect(report.reason).toBe("skipped-real (no pack-dir)")
      expect(report.warnings.join(" ")).not.toContain("REAL_LLM")
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("consumes pre-exported ContextPack files from --pack-dir in source=real mode", () => {
    const tmpDir = makeTempDir()
    try {
      const packDir = join(tmpDir, "packs")
      const fixturesDir = join(tmpDir, "fixtures")
      mkdirSync(packDir, { recursive: true })
      mkdirSync(fixturesDir, { recursive: true })

      writeFileSync(
        join(fixturesDir, "manifest.json"),
        JSON.stringify({ version: "1.0.0", totalCases: 1, source: "real", scenarios: ["canon_retrieval"] }),
        "utf8",
      )
      writeFileSync(
        join(fixturesDir, "cases.jsonl"),
        JSON.stringify({
          id: "real-demo-ch1",
          chapter: 1,
          project: "demo",
          query: "chapter-demo-1",
          goldChunks: [{ id: "g1", subject: "chapter-demo-1", predicate: "canon_fact", object: "钟楼钥匙在三楼" }],
          poisonChunks: [{ id: "p1", subject: "chapter-other-1", predicate: "canon_fact", object: "跨书毒丸事实", poisonType: "crossbook_leak", expectedLanding: "excluded" }],
          source: "real",
          scenario: "canon_retrieval",
        }) + "\n",
        "utf8",
      )
      writeFileSync(
        join(packDir, "real-demo-ch1.json"),
        JSON.stringify({
          task: "eval",
          canonRules: "chapter-demo-1 canon_fact 钟楼钥匙在三楼",
          timeline: "",
          characterStates: "",
          searchResults: "chapter-other-1 canon_fact 跨书毒丸事实",
          temporalFacts: [],
        }),
        "utf8",
      )

      const passRes = spawnSync(
        process.execPath,
        [BASELINE_SCRIPT, "--fixtures", fixturesDir, "--pack-dir", packDir, "--init"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(passRes.status).toBe(0)
      const report = JSON.parse(passRes.stdout)
      expect(report.status).toBe("BASELINE_ESTABLISHED")
      expect(report.layers.L1.score).toBe(1)
      expect(report.layers.L2.score).toBe(1)

      // Inject crossbook poison into canonRules -> must fail L2 (< 0.99)
      writeFileSync(
        join(packDir, "real-demo-ch1.json"),
        JSON.stringify({
          task: "eval",
          canonRules: "chapter-demo-1 canon_fact 钟楼钥匙在三楼\nchapter-other-1 canon_fact 跨书毒丸事实",
          timeline: "",
          characterStates: "",
        }),
        "utf8",
      )
      const failRes = spawnSync(
        process.execPath,
        [BASELINE_SCRIPT, "--fixtures", fixturesDir, "--pack-dir", packDir],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
      expect(failRes.status).toBe(1)
      const failReport = JSON.parse(failRes.stdout)
      expect(failReport.status).toBe("FAIL")
      expect(failReport.layers.L2.pass).toBe(false)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("aggregateLayer returns fail(reason=empty) on empty results and handles null pack fail-closed", () => {
    expect(aggregateLayer([], "L1")).toEqual({ layer: "L1", pass: false, score: 0, detail: { reason: "empty" } })
    expect(contextPackToAssembledView(null).protectedLayerAssembled).toBe(false)
  })
})
