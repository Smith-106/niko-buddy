import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  buildV8IgnoreBaselinePayload,
  countV8IgnoresInSource,
  inspectV8IgnoresInSource,
  measureV8Ignores,
  validateV8IgnoreRatchet,
} from "./check-v8-ignore-ratchet.mjs"

describe("check-v8-ignore-ratchet: comment-aware counting", () => {
  it("counts real line, block, template-expr, and JSX comments", () => {
    const tsCode = [
      "// v8 ignore next -- line comment",
      "const a = 1",
      "/* v8 ignore start -- block start */",
      "const b = 2",
      "/* v8 ignore stop */",
      "const c = `prefix ${/* v8 ignore next -- inside expr */ a} suffix`",
    ].join("\n")
    expect(countV8IgnoresInSource(tsCode, "sample.ts")).toBe(4)

    const tsxCode = [
      "export function Demo() {",
      "  return (",
      "    <div>",
      "      don't treat apostrophe as string",
      "      {/* v8 ignore next -- jsx comment */}",
      "      <span>ok</span>",
      "    </div>",
      "  )",
      "}",
    ].join("\n")
    expect(countV8IgnoresInSource(tsxCode, "demo.tsx")).toBe(1)
  })

  it("ignores v8 ignore inside string, template, regex literals, and JSX text", () => {
    const tsCode = [
      'const s1 = "/* v8 ignore next */"',
      "const s2 = '// v8 ignore start'",
      "const s3 = `multiline\n/* v8 ignore next */\n// v8 ignore stop`",
      "const re = /v8 ignore/g",
      'const sameLine = "http://example.com" /* v8 ignore next -- real after string */',
      "const escaped = \"\\\"/* v8 ignore next */\\\"\"",
    ].join("\n")
    expect(countV8IgnoresInSource(tsCode, "strings.ts")).toBe(1)

    const tsxCode = [
      "export function Panel() {",
      '  return <div title="/* v8 ignore next */">/* v8 ignore next */</div>',
      "}",
    ].join("\n")
    expect(countV8IgnoresInSource(tsxCode, "panel.tsx")).toBe(0)
  })

  it("measureV8Ignores excludes literals and test/declaration files", () => {
    const dir = mkdtempSync(join(tmpdir(), "v8-ignore-ratchet-"))
    try {
      mkdirSync(join(dir, "src"), { recursive: true })
      writeFileSync(
        join(dir, "src", "real.ts"),
        'const hint = "/* v8 ignore next */"\n/* v8 ignore next -- real */\nexport const x = hint\n',
        "utf8",
      )
      writeFileSync(
        join(dir, "src", "literal-only.ts"),
        'export const doc = "/* v8 ignore start */"\n',
        "utf8",
      )
      writeFileSync(
        join(dir, "src", "real.spec.ts"),
        "/* v8 ignore next */\nexport const t = 1\n",
        "utf8",
      )
      writeFileSync(
        join(dir, "src", "types.d.ts"),
        "/* v8 ignore next */\nexport type T = string\n",
        "utf8",
      )

      const measured = measureV8Ignores(dir)
      expect(measured).toEqual({
        total: 1,
        files: { "src/real.ts": 1 },
        unreasonedTotal: 0,
        unreasonedFiles: {},
      })

      expect(validateV8IgnoreRatchet(measured, { total: 1, files: { "src/real.ts": 1 } }).ok).toBe(true)
      expect(validateV8IgnoreRatchet(measured, { total: 0, files: {} }).ok).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("enforces mandatory -- <reason> on non-stop directives and blocks new unreasoned ignores", () => {
    const code = [
      "// v8 ignore next -- valid line reason",
      "const a = 1",
      "/* v8 ignore start -- valid block reason */",
      "const b = 2",
      "/* v8 ignore stop */",
      "/* v8 ignore next 2 -- valid counted reason */",
      "const c = 3",
      "/* v8 ignore next */",
      "const d = 4",
      "/* v8 ignore start */",
      "const e = 5",
      "/* v8 ignore stop */",
    ].join("\n")

    const inspected = inspectV8IgnoresInSource(code, "reasoned.ts")
    expect(inspected).toEqual({ total: 7, unreasoned: 2 })

    const actual = {
      total: 2,
      files: { "src/a.ts": 2 },
      unreasonedTotal: 1,
      unreasonedFiles: { "src/a.ts": 1 },
    }
    // 即使总数未超过基线，新增无理由 v8 ignore 仍必须失败
    const blocked = validateV8IgnoreRatchet(actual, {
      total: 2,
      unreasonedTotal: 0,
      files: { "src/a.ts": 2 },
      unreasonedFiles: {},
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.details.some((d) => d.includes("禁止新增无理由 v8 ignore"))).toBe(true)

    // 历史基线记录的无理由数下降时放行并给出收紧提示
    const improved = validateV8IgnoreRatchet(
      { total: 2, files: { "src/a.ts": 2 }, unreasonedTotal: 0, unreasonedFiles: {} },
      { total: 2, files: { "src/a.ts": 2 }, unreasonedTotal: 1, unreasonedFiles: { "src/a.ts": 1 } },
    )
    expect(improved.ok).toBe(true)
    expect(improved.decreased.some((d) => d.includes("无理由 v8 ignore 减少"))).toBe(true)

    const payload = buildV8IgnoreBaselinePayload(actual)
    expect(payload).toEqual({
      version: 2,
      total: 2,
      unreasonedTotal: 1,
      files: { "src/a.ts": 2 },
      unreasonedFiles: { "src/a.ts": 1 },
    })
  })
})
