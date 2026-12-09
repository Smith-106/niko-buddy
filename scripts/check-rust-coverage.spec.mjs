import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import {
  extractRustCoverageMetrics,
  main as checkRustCoverageMain,
  parseRustCoverageArgs,
  validateRustCoverageRatchet,
  writeRustCoverageBaseline,
} from "./check-rust-coverage.mjs"

function makeRustSummary({ lines = 50, functions = 45, regions = 40 } = {}) {
  return {
    type: "llvm.coverage.json.export",
    version: "2.0.1",
    data: [
      {
        totals: {
          lines: { covered: Math.round(lines * 10), count: 1000, percent: lines },
          functions: { covered: Math.round(functions * 10), count: 1000, percent: functions },
          regions: { covered: Math.round(regions * 10), count: 1000, percent: regions },
        },
      },
    ],
  }
}

describe("check-rust-coverage: ratchet & fail-closed validation", () => {
  it("parses CLI arguments and rejects invalid flag values", () => {
    expect(parseRustCoverageArgs(["--summary=s.json", "--baseline", "b.json", "--write-baseline"])).toEqual({
      summaryPath: "s.json",
      baselinePath: "b.json",
      writeBaseline: true,
      failOnBootstrap: false,
      floors: { lines: null, functions: null, regions: null },
      error: null,
    })
    expect(
      parseRustCoverageArgs(["--fail-on-bootstrap", "--min-lines", "45.5", "--min-functions=40", "--min-regions", "35"]),
    ).toEqual({
      summaryPath: "rust-coverage-summary.json",
      baselinePath: "scripts/rust-coverage-baseline.json",
      writeBaseline: false,
      failOnBootstrap: true,
      floors: { lines: 45.5, functions: 40, regions: 35 },
      error: null,
    })
    expect(parseRustCoverageArgs(["--min-lines", "105"]).error).toContain("0 到 100")
    expect(parseRustCoverageArgs(["--min-regions="]).error).toContain("缺少百分比数值")
    expect(parseRustCoverageArgs(["--summary"]).error).toContain("缺少文件路径")
    expect(parseRustCoverageArgs(["--unknown"]).error).toContain("未知参数")
  })

  it("passes bootstrap mode when summary is valid and fails closed on malformed summary", () => {
    const dir = mkdtempSync(join(tmpdir(), "rust-cov-"))
    try {
      const summaryPath = join(dir, "summary.json")
      const baselinePath = join(dir, "baseline.json")
      writeFileSync(baselinePath, JSON.stringify({ version: 1, bootstrap: true, lines: 0, functions: 0, regions: 0 }))
      writeFileSync(summaryPath, JSON.stringify(makeRustSummary({ lines: 42.345, functions: 38.1, regions: 35.9 })))

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        expect(checkRustCoverageMain(["--summary", summaryPath, "--baseline", baselinePath], dir)).toBe(0)
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("bootstrap baseline active"))

        writeFileSync(summaryPath, "{not-json", "utf8")
        expect(checkRustCoverageMain(["--summary", summaryPath, "--baseline", baselinePath], dir)).toBe(1)

        writeFileSync(summaryPath, JSON.stringify({ data: [{ totals: { lines: { covered: 5, count: 3, percent: 120 } } }] }))
        expect(checkRustCoverageMain(["--summary", summaryPath, "--baseline", baselinePath], dir)).toBe(1)
        expect(extractRustCoverageMetrics({ data: [] })).toBeNull()
      } finally {
        logSpy.mockRestore()
        errSpy.mockRestore()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("supports --write-baseline from bootstrap, passes equal/higher, and rejects regression", () => {
    const dir = mkdtempSync(join(tmpdir(), "rust-cov-write-"))
    try {
      const summaryPath = join(dir, "summary.json")
      const baselinePath = join(dir, "baseline.json")
      writeFileSync(baselinePath, JSON.stringify({ version: 1, bootstrap: true, lines: 0, functions: 0, regions: 0 }))
      writeFileSync(summaryPath, JSON.stringify(makeRustSummary({ lines: 48.5, functions: 44.2, regions: 41.0 })))

      const first = writeRustCoverageBaseline({ summaryPath, baselinePath, rootDir: dir })
      expect(first.ok).toBe(true)
      const saved = JSON.parse(readFileSync(baselinePath, "utf8"))
      expect(saved.bootstrap).toBe(false)
      expect(saved.lines).toBe(48.5)

      const pass = validateRustCoverageRatchet(makeRustSummary({ lines: 49.0, functions: 44.2, regions: 41.0 }), saved)
      expect(pass.ok).toBe(true)
      expect(pass.improved).toHaveLength(1)

      writeFileSync(summaryPath, JSON.stringify(makeRustSummary({ lines: 47.9, functions: 44.2, regions: 41.0 })))
      const drop = writeRustCoverageBaseline({ summaryPath, baselinePath, rootDir: dir })
      expect(drop.ok).toBe(false)
      expect(JSON.parse(readFileSync(baselinePath, "utf8")).lines).toBe(48.5)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("validates the repo non-bootstrap baseline file resolves cleanly and enforces failOnBootstrap on bootstrap fixtures", () => {
    for (const fileName of ["rust-coverage-baseline.json", "rust-coverage-baseline-linux.json"]) {
      const parsed = JSON.parse(
        readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), fileName), "utf8"),
      )
      expect(parsed.bootstrap).toBe(false)
      expect(parsed.lines).toBeGreaterThan(0)
      expect(parsed.functions).toBeGreaterThan(0)
      expect(parsed.regions).toBeGreaterThan(0)

      const matchingSummary = makeRustSummary({
        lines: parsed.lines,
        functions: parsed.functions,
        regions: parsed.regions,
      })
      expect(validateRustCoverageRatchet(matchingSummary, parsed, { failOnBootstrap: true }).ok).toBe(true)
    }

    const bootstrapBaseline = { version: 1, bootstrap: true, lines: 0, functions: 0, regions: 0 }
    expect(validateRustCoverageRatchet(makeRustSummary(), bootstrapBaseline).ok).toBe(true)
    const strictBootstrap = validateRustCoverageRatchet(makeRustSummary(), bootstrapBaseline, { failOnBootstrap: true })
    expect(strictBootstrap.ok).toBe(false)
    expect(strictBootstrap.details[0]).toContain("bootstrap")
  })

  it("enforces optional --min-lines/--min-functions/--min-regions floor thresholds", () => {
    const dir = mkdtempSync(join(tmpdir(), "rust-cov-floor-"))
    try {
      const summaryPath = join(dir, "summary.json")
      const baselinePath = join(dir, "baseline.json")
      writeFileSync(baselinePath, JSON.stringify({ version: 1, bootstrap: false, lines: 30, functions: 30, regions: 30 }))
      writeFileSync(summaryPath, JSON.stringify(makeRustSummary({ lines: 48, functions: 42, regions: 38 })))

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        expect(
          checkRustCoverageMain(
            ["--summary", summaryPath, "--baseline", baselinePath, "--min-lines", "45", "--min-regions=35"],
            dir,
          ),
        ).toBe(0)
        expect(
          checkRustCoverageMain(
            ["--summary", summaryPath, "--baseline", baselinePath, "--min-lines", "50", "--min-functions=45"],
            dir,
          ),
        ).toBe(1)
        expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("低于最低下限"))
      } finally {
        logSpy.mockRestore()
        errSpy.mockRestore()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
