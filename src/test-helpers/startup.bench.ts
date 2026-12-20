/**
 * Startup benchmark — delegates to the real production-bundle benchmark in
 * `scripts/bench-startup.mjs` (D7.4) rather than timing mocked vi.fn() calls.
 *
 * Run: npx vitest run src/test-helpers/startup.bench.ts
 * Authoritative CI gate: `npm run bench:startup` (runs with --experimental-vm-modules).
 */

import fs from "node:fs"
import path from "node:path"
import { describe, it, expect } from "vitest"
import { runStartupBenchmark } from "../../scripts/bench-startup.mjs"

const DIST_DIR = path.resolve(process.cwd(), "dist")

describe("Startup Production Bundle Benchmark (D7.4)", () => {
  it("measures real dist/ entry read & V8 parse/compile timing when dist/ exists", () => {
    if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
      // Allow unit-only test runs without a prior `vite build`; CI enforces `vite build && npm run bench:startup`.
      expect(fs.existsSync(path.join(DIST_DIR, "index.html"))).toBe(false)
      return
    }
    const result = runStartupBenchmark(DIST_DIR, { iterations: 5 })
    expect(result.metrics).not.toBeNull()
    expect(result.metrics!.entryScriptCount).toBeGreaterThan(0)
    expect(result.metrics!.warmIterations).toBe(4)
    expect(result.metrics!.coldDiskReadMs).toBeGreaterThan(0)
  })
})
