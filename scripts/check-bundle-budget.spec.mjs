// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { evaluateBundleBudget } from "./check-bundle-budget.mjs"

describe("check-bundle-budget (D7.4)", () => {
  it("fails closed when dist/index.html is missing", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nb-bundle-missing-"))
    try {
      const res = evaluateBundleBudget(tmp)
      expect(res.ok).toBe(false)
      expect(res.failures[0]).toContain("Missing dist/index.html")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("passes within ceilings and fails when entry/chunk/CSS ceilings are exceeded", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nb-bundle-ok-"))
    try {
      const assets = path.join(tmp, "assets")
      fs.mkdirSync(assets, { recursive: true })
      fs.writeFileSync(
        path.join(tmp, "index.html"),
        '<!doctype html><script type="module" src="/assets/entry-abc.js"></script>',
      )
      fs.writeFileSync(path.join(assets, "entry-abc.js"), "console.log('hello');")
      fs.writeFileSync(path.join(assets, "style-abc.css"), "body{color:black;}")

      const ok = evaluateBundleBudget(tmp, {
        maxEntryJsGzipKiB: 10,
        maxSingleJsChunkGzipKiB: 10,
        maxTotalJsGzipKiB: 10,
        maxTotalCssGzipKiB: 10,
      })
      expect(ok.ok).toBe(true)
      expect(ok.metrics?.jsCount).toBe(1)
      expect(ok.metrics?.cssCount).toBe(1)

      const fail = evaluateBundleBudget(tmp, {
        maxEntryJsGzipKiB: 0.001,
        maxSingleJsChunkGzipKiB: 0.001,
        maxBusinessJsChunkGzipKiB: 0.001,
        maxTotalJsGzipKiB: 0.001,
        maxTotalCssGzipKiB: 0.001,
        maxStaticAssetKiB: 10,
      })
      expect(fail.ok).toBe(false)
      expect(fail.failures.length).toBe(5)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("fails closed on empty entry scripts, missing referenced entry files, sourcemap leaks, and oversized static/business assets", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nb-bundle-hard-"))
    try {
      const assets = path.join(tmp, "assets")
      fs.mkdirSync(assets, { recursive: true })
      fs.writeFileSync(path.join(tmp, "index.html"), "<!doctype html><div>no scripts</div>")
      fs.writeFileSync(path.join(assets, "orphan.js"), "console.log(1);//# sourceMappingURL=orphan.js.map")
      fs.writeFileSync(path.join(assets, "orphan.js.map"), "{}")
      fs.writeFileSync(path.join(assets, "huge.png"), Buffer.alloc(4096, 1))

      const res = evaluateBundleBudget(tmp, {
        maxEntryJsGzipKiB: 10,
        maxSingleJsChunkGzipKiB: 10,
        maxBusinessJsChunkGzipKiB: 10,
        maxTotalJsGzipKiB: 10,
        maxTotalCssGzipKiB: 10,
        maxStaticAssetKiB: 1,
      })
      expect(res.ok).toBe(false)
      expect(res.failures.some((f) => f.includes("No entry JS scripts"))).toBe(true)
      expect(res.failures.some((f) => f.includes("sourcemap files"))).toBe(true)
      expect(res.failures.some((f) => f.includes("sourceMappingURL"))).toBe(true)
      expect(res.failures.some((f) => f.includes("Largest static asset huge.png"))).toBe(true)

      fs.writeFileSync(
        path.join(tmp, "index.html"),
        '<script type="module" src="/assets/missing-entry.js"></script><link rel="stylesheet" href="/assets/missing.css">',
      )
      const missingRes = evaluateBundleBudget(tmp)
      expect(missingRes.ok).toBe(false)
      expect(missingRes.failures.some((f) => f.includes("missing-entry.js"))).toBe(true)
      expect(missingRes.failures.some((f) => f.includes("missing.css"))).toBe(true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
