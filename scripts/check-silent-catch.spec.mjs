import { describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  inspectSourceSilentCatches,
  isSilentCatchTargetFile,
  main,
  runSilentCatchCheck,
  validateSilentCatchRatchet,
} from "./check-silent-catch.mjs"

const ROOT = resolve(__dirname, "..")

describe("check-silent-catch (R6-A05)", () => {
  it("targets only non-test non-declaration TS/TSX under src/", () => {
    expect(isSilentCatchTargetFile("src/App.tsx")).toBe(true)
    expect(isSilentCatchTargetFile("src/lib/trash.ts")).toBe(true)
    expect(isSilentCatchTargetFile("src\\lib\\trash.ts")).toBe(true)
    expect(isSilentCatchTargetFile("src/App.spec.tsx")).toBe(false)
    expect(isSilentCatchTargetFile("src/types/env.d.ts")).toBe(false)
    expect(isSilentCatchTargetFile("scripts/check-silent-catch.mjs")).toBe(false)
  })

  it("detects silent promise .catch, .then rejection handler, empty catch, and bare fallback catch via AST", () => {
    const sample = `
      async function f() {
        await foo().catch(() => {})
        await foo().catch(function () { return null })
        await foo().then((x) => x, () => ({ ok: false }))
        try {
          doWork()
        } catch {}
        try {
          doOther()
        } catch {
          return []
        }
      }
    `
    const res = inspectSourceSilentCatches("src/sample.ts", sample)
    expect(res.silentPromiseCatch).toBe(3)
    expect(res.emptyTryCatch).toBe(1)
    expect(res.bareTryCatchFallback).toBe(1)
    expect(res.total).toBe(5)
  })

  it("ignores comments/strings and allows observable error handlers", () => {
    const sample = `
      // try {} catch {} .catch(() => {})
      const doc = "foo().catch(() => {})"
      async function ok() {
        await a().catch((err) => { logger.warn("s", "fail", { error: err }) })
        await b().catch((err) => console.error(err))
        await c().then((v) => v, (err) => { toast.error(String(err)); return null })
        try {
          d()
        } catch (err) {
          context?.recordGap?.("k", String(err))
          return null
        }
        try {
          e()
        } catch {
          warnings.push("degraded")
          return []
        }
        try {
          g()
        } catch {
          throw new Error("fatal")
        }
      }
    `
    const res = inspectSourceSilentCatches("src/clean.ts", sample)
    expect(res.total).toBe(0)
    expect(res.hits).toEqual([])
  })

  it("does not credit outer silent catch with inner try-catch logging", () => {
    const sample = `
      function nested() {
        try {
          outerOp()
        } catch {
          try {
            cleanup()
          } catch (innerErr) {
            logger.warn("cleanup", "failed", { error: innerErr })
          }
          return null
        }
      }
    `
    const res = inspectSourceSilentCatches("src/nested.ts", sample)
    expect(res.bareTryCatchFallback).toBe(1)
  })

  it("enforces zero anchors and only-down ratchet", () => {
    const baseline = { total: 5, files: { "src/a.ts": 3, "src/b.ts": 2 } }
    const anchors = new Set(["src/anchor.ts"])

    expect(
      validateSilentCatchRatchet({ total: 5, files: { "src/a.ts": 3, "src/b.ts": 2 } }, baseline, anchors).ok,
    ).toBe(true)

    const anchorHit = validateSilentCatchRatchet(
      { total: 6, files: { "src/a.ts": 3, "src/b.ts": 2, "src/anchor.ts": 1 } },
      baseline,
      anchors,
    )
    expect(anchorHit.ok).toBe(false)
    expect(anchorHit.details.some((d) => d.includes("src/anchor.ts"))).toBe(true)

    const newFile = validateSilentCatchRatchet(
      { total: 6, files: { "src/a.ts": 3, "src/b.ts": 2, "src/new.ts": 1 } },
      baseline,
      anchors,
    )
    expect(newFile.ok).toBe(false)
    expect(newFile.details.some((d) => d.includes("src/new.ts"))).toBe(true)

    const regressedFile = validateSilentCatchRatchet(
      { total: 5, files: { "src/a.ts": 4, "src/b.ts": 1 } },
      baseline,
      anchors,
    )
    expect(regressedFile.ok).toBe(false)
    expect(regressedFile.details.some((d) => d.includes("src/a.ts = 4"))).toBe(true)

    const improved = validateSilentCatchRatchet(
      { total: 3, files: { "src/a.ts": 2, "src/b.ts": 1 } },
      baseline,
      anchors,
    )
    expect(improved.ok).toBe(true)
    expect(improved.decreased.length).toBe(3)
  })

  it("passes on the live repository with 84 zero-catch anchor files", () => {
    const report = runSilentCatchCheck(ROOT)
    expect(report.ok, report.details.join("\n")).toBe(true)
    expect(report.summary.anchorCount).toBe(84)
  })

  it("fails when a zero-catch anchor file path does not exist on disk (ghost path)", () => {
    const report = runSilentCatchCheck(ROOT, undefined, new Set(["src/does-not-exist-ghost.ts"]))
    expect(report.ok).toBe(false)
    expect(report.details.some((d) => d.includes("幽灵路径") && d.includes("src/does-not-exist-ghost.ts"))).toBe(true)
  })

  it("refuses --write-baseline when a zero-catch anchor path does not exist on disk", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "silent-catch-ghost-"))
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const code = main(["--write-baseline"], tempRoot, new Set(["src/does-not-exist-ghost.ts"]))
      expect(code).toBe(1)
      expect(existsSync(join(tempRoot, "scripts/silent-catch-baseline.json"))).toBe(false)
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("幽灵路径"))
    } finally {
      errSpy.mockRestore()
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
