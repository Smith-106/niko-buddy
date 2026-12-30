import { describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  BOUND_BASELINE_REL_PATH,
  inspectBoundSilentCatches,
  inspectSourceSilentCatches,
  isSilentCatchTargetFile,
  main,
  runSilentCatchCheck,
  validateSilentCatchRatchet,
  validateUnobservedBoundCatchRatchet,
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

  it("does not treat info-only logger/console/toast calls as error observability (#203.14)", () => {
    const sample = `
      async function infoOnly() {
        await a().catch(() => { logger.info("s", "ignored") })
        await b().catch(() => console.info("ignored"))
        try { c() } catch { toast.info("ignored"); return null }
        try { d() } catch (err) { logger.info("s", String(err)); return null }
      }
    `
    const res = inspectSourceSilentCatches("src/info-only.ts", sample)
    expect(res.silentPromiseCatch).toBe(2)
    expect(res.bareTryCatchFallback).toBe(1)

    const bound = inspectBoundSilentCatches("src/info-only.ts", sample)
    expect(bound.unobservedBoundCatch).toBe(1)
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

  it("passes on the live repository with 163 zero-catch anchor files and 0 unused bound catches", () => {
    const report = runSilentCatchCheck(ROOT)
    expect(report.ok, report.details.join("\n")).toBe(true)
    expect(report.summary.anchorCount).toBe(163)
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
      writeFileSync(join(tempRoot, BOUND_BASELINE_REL_PATH), "{}\n", "utf8")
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

  describe("unobservedBoundCatch strict shrink-only baseline gate (#203.14 Option A)", () => {
    it("fails when a new file introduces unobservedBoundCatch not in baseline", () => {
      const res = validateUnobservedBoundCatchRatchet(
        { "src/a.ts": 1, "src/new-file.ts": 2 },
        { "src/a.ts": 1 },
      )
      expect(res.ok).toBe(false)
      expect(res.details.some((d) => d.includes("src/new-file.ts") && d.includes("新增未观测绑定 catch"))).toBe(true)
    })

    it("fails when an existing baselined file increases its unobservedBoundCatch count", () => {
      const res = validateUnobservedBoundCatchRatchet(
        { "src/a.ts": 3 },
        { "src/a.ts": 2 },
      )
      expect(res.ok).toBe(false)
      expect(res.details.some((d) => d.includes("src/a.ts = 3 处 > 基线 2 处"))).toBe(true)
    })

    it("fails on stale baseline entries (count decreased, cleared to 0, or file deleted) and prompts --shrink-baseline", () => {
      const tempRoot = mkdtempSync(join(tmpdir(), "silent-catch-bound-stale-"))
      try {
        mkdirSync(join(tempRoot, "src"), { recursive: true })
        writeFileSync(join(tempRoot, "src/decreased.ts"), "export const x = 1\n", "utf8")
        writeFileSync(join(tempRoot, "src/cleared.ts"), "export const y = 2\n", "utf8")
        // src/deleted.ts intentionally does not exist on disk
        const res = validateUnobservedBoundCatchRatchet(
          { "src/decreased.ts": 1 },
          { "src/decreased.ts": 2, "src/cleared.ts": 1, "src/deleted.ts": 1 },
          tempRoot,
        )
        expect(res.ok).toBe(false)
        expect(res.details).toHaveLength(3)
        expect(res.details.every((d) => d.includes("node scripts/check-silent-catch.mjs --shrink-baseline"))).toBe(true)
        expect(res.details.some((d) => d.includes("src/decreased.ts = 1 处 < 基线 2 处"))).toBe(true)
        expect(res.details.some((d) => d.includes("src/cleared.ts = 0 处 < 基线 1 处"))).toBe(true)
        expect(res.details.some((d) => d.includes("src/deleted.ts") && d.includes("已不存在"))).toBe(true)
      } finally {
        rmSync(tempRoot, { recursive: true, force: true })
      }
    })

    it("--shrink-baseline exits non-zero without rewriting on regression/new file, and cleanly shrinks on decrease/clear", () => {
      const tempRoot = mkdtempSync(join(tmpdir(), "silent-catch-shrink-"))
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
      try {
        mkdirSync(join(tempRoot, "src"), { recursive: true })
        mkdirSync(join(tempRoot, "scripts"), { recursive: true })
        const boundPath = join(tempRoot, BOUND_BASELINE_REL_PATH)
        writeFileSync(
          join(tempRoot, "scripts/silent-catch-baseline.json"),
          JSON.stringify({ version: 1, total: 0, files: {}, zeroAnchorFiles: [] }),
          "utf8",
        )
        const initialBaseline = `${JSON.stringify({ "src/a.ts": 2, "src/b.ts": 1, "src/gone.ts": 1 }, null, 2)}\n`
        writeFileSync(boundPath, initialBaseline, "utf8")

        // Case 1: regression (src/a.ts has 3 > 2) -> exit 1 & file untouched
        writeFileSync(
          join(tempRoot, "src/a.ts"),
          `export function f() {
            try { a() } catch (e) { return String(e) }
            try { b() } catch (e) { return String(e) }
            try { c() } catch (e) { return String(e) }
          }\n`,
          "utf8",
        )
        expect(main(["--shrink-baseline"], tempRoot, new Set())).toBe(1)
        expect(readFileSync(boundPath, "utf8")).toBe(initialBaseline)

        // Case 2: new file with violation (src/c.ts not in baseline) -> exit 1 & file untouched
        writeFileSync(
          join(tempRoot, "src/a.ts"),
          `export function f() { try { a() } catch (e) { return String(e) } }\n`,
          "utf8",
        )
        writeFileSync(
          join(tempRoot, "src/c.ts"),
          `export function g() { try { c() } catch (e) { return String(e) } }\n`,
          "utf8",
        )
        expect(main(["--shrink-baseline"], tempRoot, new Set())).toBe(1)
        expect(readFileSync(boundPath, "utf8")).toBe(initialBaseline)

        // Case 3: pure shrink (src/c.ts removed, src/a.ts 2->1, src/b.ts cleared to 0, src/gone.ts missing) -> exit 0 & shrunk
        rmSync(join(tempRoot, "src/c.ts"), { force: true })
        writeFileSync(join(tempRoot, "src/b.ts"), "export function ok() { return 1 }\n", "utf8")
        expect(main(["--shrink-baseline"], tempRoot, new Set())).toBe(0)
        expect(JSON.parse(readFileSync(boundPath, "utf8"))).toEqual({ "src/a.ts": 1 })
        // After shrinking, default check passes cleanly
        expect(main([], tempRoot, new Set())).toBe(0)
      } finally {
        errSpy.mockRestore()
        logSpy.mockRestore()
        rmSync(tempRoot, { recursive: true, force: true })
      }
    })
  })
})
