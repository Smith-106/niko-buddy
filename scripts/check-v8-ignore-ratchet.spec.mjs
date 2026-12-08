import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  countV8IgnoresInSource,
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
      })

      expect(validateV8IgnoreRatchet(measured, { total: 1, files: { "src/real.ts": 1 } }).ok).toBe(true)
      expect(validateV8IgnoreRatchet(measured, { total: 0, files: {} }).ok).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
