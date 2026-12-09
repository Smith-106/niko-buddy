import { describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  inspectBoundSilentCatches,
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
    expect(isSilentCatchTargetFile("src/test-helpers/setup-novel-host.ts")).toBe(false)
    expect(isSilentCatchTargetFile("src\\test-helpers\\setup-novel-host.ts")).toBe(false)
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

  it("passes on the live repository with 179 zero-catch anchor files and 0 unused bound catches", () => {
    const report = runSilentCatchCheck(ROOT)
    expect(report.ok, report.details.join("\n")).toBe(true)
    expect(report.summary.anchorCount).toBe(179)
    expect(report.summary.unusedBoundFiles).toBe(0)
  }, 120_000)

  it("honors custom anchorFiles passed to main() in default check mode (W28 NBF-01)", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "silent-catch-main-anchor-"))
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      mkdirSync(join(tempRoot, "src"), { recursive: true })
      mkdirSync(join(tempRoot, "scripts"), { recursive: true })
      writeFileSync(
        join(tempRoot, "src/dirty.ts"),
        "export function run() { try { return 1 } catch { return 0 } }\n",
        "utf8",
      )
      writeFileSync(
        join(tempRoot, "scripts/silent-catch-baseline.json"),
        JSON.stringify({ version: 1, total: 1, files: { "src/dirty.ts": 1 }, zeroAnchorFiles: [] }),
        "utf8",
      )
      // 无锚点时应通过（命中数等于基线）
      expect(main([], tempRoot, new Set())).toBe(0)
      // 传入自定义锚点指向有静默捕获的文件时，默认检查模式必须返回失败
      expect(main([], tempRoot, new Set(["src/dirty.ts"]))).toBe(1)
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("src/dirty.ts"))
      // 传入不存在的幽灵自定义锚点时也必须失败
      errSpy.mockClear()
      expect(main([], tempRoot, new Set(["src/ghost.ts"]))).toBe(1)
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("幽灵路径"))
    } finally {
      errSpy.mockRestore()
      logSpy.mockRestore()
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it("classifies bound silent catches and blocks unused-binding bypass on zero anchors", () => {
    const sample = `
      function f() {
        try { a() } catch (_err) { return null }
        try { b() } catch (err) { void err; return [] }
        try { c() } catch (err) { err; return false }
        try { d() } catch (err) { return { ok: false, error: String(err) } }
        try { e() } catch (err) { logger.warn("s", "fail", { err }); return null }
        try { g() } catch ({ message }) { return null }
        try { h() } catch (err) { const fn = (err: number) => err + 1; return fn(1) }
      }
    `
    const bound = inspectBoundSilentCatches("src/bound.ts", sample)
    expect(bound.unusedBoundCatch).toBe(5)
    expect(bound.unobservedBoundCatch).toBe(1)
    expect(bound.total).toBe(6)

    const validation = validateSilentCatchRatchet(
      { total: 0, files: {}, unusedBoundFiles: { "src/anchor.ts": 1, "src/non-anchor.ts": 2 } },
      { total: 0, files: {} },
      new Set(["src/anchor.ts"]),
    )
    expect(validation.ok).toBe(false)
    expect(validation.details.some((d) => d.includes("未使用绑定变量") && d.includes("src/anchor.ts"))).toBe(true)
    expect(validation.details.some((d) => d.includes("未使用绑定变量") && d.includes("src/non-anchor.ts"))).toBe(true)
  })

  it("fails when a zero-catch anchor file path does not exist on disk (ghost path)", () => {
    const report = runSilentCatchCheck(ROOT, undefined, new Set(["src/does-not-exist-ghost.ts"]))
    expect(report.ok).toBe(false)
    expect(report.details.some((d) => d.includes("幽灵路径") && d.includes("src/does-not-exist-ghost.ts"))).toBe(true)
  }, 120_000)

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
