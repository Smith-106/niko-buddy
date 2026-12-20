import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runStartupBenchmark, STARTUP_BUDGETS } from "./bench-startup.mjs"

const tempDirs = []

function makeDistFixture({ html, assets = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "niko-bench-startup-"))
  tempDirs.push(dir)
  if (html !== null) {
    fs.writeFileSync(path.join(dir, "index.html"), html, "utf8")
  }
  const assetsDir = path.join(dir, "assets")
  fs.mkdirSync(assetsDir, { recursive: true })
  for (const [name, content] of Object.entries(assets)) {
    fs.writeFileSync(path.join(assetsDir, name), content, "utf8")
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("bench-startup.mjs (D7.4)", () => {
  it("passes cleanly on valid entry JS/CSS fixture within budgets", () => {
    const dir = makeDistFixture({
      html: `<!doctype html><html><head>
        <script type="module" src="/assets/index-abc.js"></script>
        <link rel="modulepreload" href="/assets/react-vendor-123.js">
        <link rel="stylesheet" href="/assets/index-abc.css">
      </head><body></body></html>`,
      assets: {
        "index-abc.js": `import { x } from "./react-vendor-123.js"; export const boot = () => x + 1;`,
        "react-vendor-123.js": `export const x = 41;`,
        "index-abc.css": `body { color: #111; }`,
      },
    })

    const res = runStartupBenchmark(dir, { iterations: 4 })
    expect(res.ok).toBe(true)
    expect(res.failures).toEqual([])
    expect(res.metrics.entryScriptCount).toBe(2)
    expect(res.metrics.entryStyleCount).toBe(1)
    expect(res.metrics.compileFailures).toBe(0)
    expect(res.metrics.iterations).toBe(4)
    expect(res.metrics.warmIterations).toBe(3)
  })

  it("fails closed when dist/index.html is missing", () => {
    const dir = makeDistFixture({ html: null })
    const res = runStartupBenchmark(dir, { iterations: 1 })
    expect(res.ok).toBe(false)
    expect(res.failures[0]).toMatch(/Missing dist\/index\.html/)
  })

  it("fails closed when any entry JS chunk fails V8 parse/compile", () => {
    const dir = makeDistFixture({
      html: `<script type="module" src="/assets/broken-1.js"></script>`,
      assets: {
        "broken-1.js": `const x = ((( invalid syntax %%% ;`,
      },
    })

    const res = runStartupBenchmark(dir, { iterations: 2 })
    expect(res.ok).toBe(false)
    expect(res.metrics.compileFailures).toBeGreaterThan(0)
    expect(res.failures.some((f) => f.includes("V8 parse/compile failed"))).toBe(true)
  })

  it("fails closed when script count or raw payload exceeds budgets", () => {
    const dir = makeDistFixture({
      html: `<script type="module" src="/assets/a.js"></script><link rel="modulepreload" href="/assets/b.js">`,
      assets: {
        "a.js": `export const a = "${"x".repeat(4096)}";`,
        "b.js": `export const b = 2;`,
      },
    })

    const res = runStartupBenchmark(dir, {
      iterations: 1,
      budgets: {
        ...STARTUP_BUDGETS,
        maxEntryScriptCount: 1,
        maxEntryRawKiB: 1,
      },
    })
    expect(res.ok).toBe(false)
    expect(res.failures.some((f) => f.includes("Entry JS script count 2 > budget 1"))).toBe(true)
    expect(res.failures.some((f) => f.includes("Entry raw payload"))).toBe(true)
  })
})
