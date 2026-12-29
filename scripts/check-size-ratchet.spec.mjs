import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  BASELINE_PATH,
  FILE_MAX_LINES,
  FUNCTION_MAX_LINES,
  measureRustFile,
  measureTsFile,
  runSizeRatchetCheck,
  validateSizeRatchet,
} from "./check-size-ratchet.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

describe("check-size-ratchet", () => {
  it("measures TS/TSX file lines and named/arrow functions without line numbers in keys", () => {
    const bodyLines = Array.from({ length: 10 }, (_, i) => `  const v${i} = ${i}`).join("\n")
    const code = [
      `export class PanelController {`,
      `  renderBody() {`,
      bodyLines,
      `    return v0`,
      `  }`,
      `}`,
      `export function buildSummary() {`,
      bodyLines,
      `  return 1`,
      `}`,
      `export const formatItem = (x: number) => {`,
      bodyLines,
      `  return x + 1`,
      `}`,
    ].join("\n")

    const measured = measureTsFile(code, "src/demo/panel.ts")
    expect(measured.fileLines).toBe(code.split("\n").length)
    expect(measured.functions["src/demo/panel.ts::PanelController/renderBody"]).toBe(13)
    expect(measured.functions["src/demo/panel.ts::buildSummary"]).toBe(13)
    expect(measured.functions["src/demo/panel.ts::formatItem"]).toBe(13)
    for (const key of Object.keys(measured.functions)) {
      expect(key).not.toMatch(/:\d+$/)
    }
  })

  it("measures object-literal arrow/function methods and oversized inline callbacks and rejects stale inline baseline entries (#203.14)", () => {
    const filler = Array.from({ length: 155 }, (_, i) => `    const line${i} = ${i}`).join("\n")
    const code = [
      `export const handlers = {`,
      `  handleBigAction: () => {`,
      filler,
      `    return line0`,
      `  },`,
      `}`,
      `export function Component() {`,
      `  useEffect(() => {`,
      filler,
      `    return undefined`,
      `  }, [])`,
      `}`,
    ].join("\n")

    const measured = measureTsFile(code, "src/demo/inline.tsx")
    expect(measured.functions["src/demo/inline.tsx::handleBigAction"]).toBeGreaterThan(FUNCTION_MAX_LINES)
    expect(measured.functions["src/demo/inline.tsx::Component/useEffect$callback"]).toBeGreaterThan(FUNCTION_MAX_LINES)

    const emptyBase = { version: 1, files: {}, functions: {} }
    const unbaselined = validateSizeRatchet({ files: {}, functions: measured.functions }, emptyBase)
    expect(unbaselined.ok).toBe(false)
    expect(unbaselined.violations.some((v) => v.includes("handleBigAction"))).toBe(true)
    expect(unbaselined.violations.some((v) => v.includes("useEffect$callback"))).toBe(true)

    const staleCheck = validateSizeRatchet(
      { files: {}, functions: { "src/demo/inline.tsx::handleBigAction": 20 } },
      emptyBase,
      undefined,
      { version: 1, functions: { "src/demo/inline.tsx::handleBigAction": 160 } },
    )
    expect(staleCheck.ok).toBe(false)
    expect(staleCheck.violations.some((v) => v.includes("陈旧条目"))).toBe(true)
  })

  it("excludes #[cfg(test)] blocks and ignores braces in comments/strings/raw-strings in Rust files", () => {
    const prodFnLines = Array.from({ length: 6 }, (_, i) => `    let x${i} = ${i};`).join("\n")
    const testBodyLines = Array.from({ length: 200 }, (_, i) => `        assert_eq!(${i}, ${i});`).join("\n")
    const rust = [
      `pub struct Runner;`,
      `impl Runner {`,
      `    pub fn execute() -> &'static str {`,
      `        let _s = "fake } { fn ghost() {}";`,
      `        let _raw = r#"another } fn trap() { "#;`,
      `        // comment with } and fn commented_out() {}`,
      prodFnLines,
      `        "ok"`,
      `    }`,
      `}`,
      `#[cfg(test)]`,
      `mod tests {`,
      `    #[test]`,
      `    fn huge_test_only_fn() {`,
      testBodyLines,
      `    }`,
      `}`,
    ].join("\n")

    const measured = measureRustFile(rust, "src-tauri/src/runner.rs")
    expect(measured.fileLines).toBe(10 + prodFnLines.split("\n").length - 1)
    expect(Object.keys(measured.functions)).toEqual(["src-tauri/src/runner.rs::Runner::execute"])
    expect(measured.functions["src-tauri/src/runner.rs::Runner::execute"]).toBe(6 + prodFnLines.split("\n").length)
  })

  it("enforces shrink-or-stay ratchet: allows shrinking, blocks new violations and baseline growth", () => {
    const baseline = {
      version: 1,
      limits: { fileMaxLines: FILE_MAX_LINES, functionMaxLines: FUNCTION_MAX_LINES },
      files: { "src/old-big.ts": 1350 },
      functions: { "src/old-big.ts::giant": 220 },
    }

    // Shrunk entries (including below hard threshold) pass
    expect(
      validateSizeRatchet(
        {
          files: { "src/old-big.ts": 1100, "src/small.ts": 80 },
          functions: { "src/old-big.ts::giant": 200, "src/small.ts::ok": 30 },
        },
        baseline,
      ).ok,
    ).toBe(true)

    // New file/function over limit fails
    const added = validateSizeRatchet(
      {
        files: { "src/old-big.ts": 1350, "src/new-giant.ts": 1205 },
        functions: { "src/old-big.ts::giant": 220, "src/new-giant.ts::bloated": 155 },
      },
      baseline,
    )
    expect(added.ok).toBe(false)
    expect(added.violations).toEqual([
      "新增超限文件: src/new-giant.ts = 1205 行 > 上限 1200 行（未登记于基线）",
      "新增超限函数: src/new-giant.ts::bloated = 155 行 > 上限 150 行（未登记于基线）",
    ])

    // Baseline growth fails
    const regressed = validateSizeRatchet(
      {
        files: { "src/old-big.ts": 1351 },
        functions: { "src/old-big.ts::giant": 221 },
      },
      baseline,
    )
    expect(regressed.ok).toBe(false)
    expect(regressed.violations).toEqual([
      "文件体积棘轮回涨: src/old-big.ts = 1351 行 > 基线 1350 行（只降不升）",
      "函数体积棘轮回涨: src/old-big.ts::giant = 221 行 > 基线 220 行（只降不升）",
    ])
  })

  it("passes on live repository and keeps split mega-files out of baseline.files", () => {
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"))
    const fileKeys = Object.keys(baseline.files)
    expect(fileKeys.some((k) => k.includes("mcp_server/tools"))).toBe(false)
    expect(fileKeys.some((k) => k.includes("antigravity-acp-view"))).toBe(false)
    expect(fileKeys.some((k) => k.includes("preview-panel"))).toBe(false)
    expect(fileKeys.some((k) => k.includes("main-control-view"))).toBe(false)
    expect(fileKeys).not.toContain("src/lib/changelog.ts")

    const report = runSizeRatchetCheck(ROOT, BASELINE_PATH)
    expect(report.violations).toEqual([])
    expect(report.ok).toBe(true)
  }, 120_000)

  it("fails closed when baseline file is missing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ratchet-missing-"))
    try {
      mkdirSync(join(tmp, "scripts"), { recursive: true })
      const report = runSizeRatchetCheck(tmp, join(tmp, "scripts/size-ratchet-baseline.json"))
      expect(report.ok).toBe(false)
      expect(report.violations[0]).toContain("缺少体积棘轮基线文件")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("ignores non-production test helpers when collecting live temp repo measurements", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ratchet-tmp-"))
    try {
      const longSpec = Array.from({ length: 1300 }, (_, i) => `export const x${i} = ${i}`).join("\n")
      const helperPath = join(tmp, "src/lib/test-helpers/big.ts")
      mkdirSync(dirname(helperPath), { recursive: true })
      writeFileSync(helperPath, longSpec, "utf8")
      const baselinePath = join(tmp, "scripts/size-ratchet-baseline.json")
      mkdirSync(dirname(baselinePath), { recursive: true })
      writeFileSync(baselinePath, JSON.stringify({ version: 1, files: {}, functions: {} }), "utf8")
      const report = runSizeRatchetCheck(tmp, baselinePath)
      expect(report.ok).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
