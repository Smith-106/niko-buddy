import { describe, expect, it } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { scanRustDeadCodeAllows } from "./check-rust-dead-code.mjs"
import { measureDeadExports, validateDeadExportsRatchet } from "./check-dead-exports.mjs"
import { extractActiveClaudeAnchors, runClaudeAnchorsCheck } from "./check-claude-anchors.mjs"

describe("Wave 4 D5.3/D5.4 static analysis gates", () => {
  it("scanRustDeadCodeAllows catches production allow(dead_code) but ignores comments and #[cfg(test)] mod", () => {
    const src = `
// #[allow(dead_code)] in comment
const MSG: &str = "#[allow(dead_code)] in string";
#[allow(dead_code)]
fn leaked_helper() {}
#[cfg_attr(not(test), allow(dead_code))]
fn gated_helper() {}
#![allow(dead_code)]

#[cfg(test)]
mod tests {
    #[allow(dead_code)]
    fn test_only_helper() {}
}
`
    const hits = scanRustDeadCodeAllows(src, "src-tauri/src/sample.rs")
    expect(hits.map((h) => h.line)).toEqual([4, 6, 8])
  })

  it("scanRustDeadCodeAllows also catches unused_imports, unused_variables, unused_mut, and cfg_attr variants", () => {
    const src = `
#[allow(unused_imports)]
use std::path::Path;
fn demo(#[allow(unused_variables)] x: i32) {
    #[allow(unused_mut)]
    let mut y = 1;
    let _ = y;
}
#[cfg_attr(not(windows), allow(unused_variables))]
fn cross_platform(v: i32) { let _ = v; }
#[cfg(test)]
mod tests {
    #[allow(unused_imports)]
    use std::fs;
}
`
    const hits = scanRustDeadCodeAllows(src, "src-tauri/src/unused_sample.rs")
    expect(hits.map((h) => h.line)).toEqual([2, 4, 5, 9])
  })

  it("scanRustDeadCodeAllows handles multi-line raw strings, char literals containing quotes, and lifetimes", () => {
    const src = [
      'const RAW: &str = r#"',
      '#[allow(dead_code)]',
      'fake "quote" inside raw string',
      '"#;',
      "const QUOTE_CHAR: char = '\"';",
      "#[allow(dead_code)]",
      "fn after_quote_char<'a>(s: &'a str) -> &'a str { s }",
      'const BYTES: &[u8] = br##"#[allow(dead_code)]"##;',
      "/* nested /* #[allow(dead_code)] */ comment */",
      "#[allow(dead_code)]",
      "fn after_nested_comment() {}",
    ].join("\n")

    const hits = scanRustDeadCodeAllows(src, "src-tauri/src/raw_sample.rs")
    expect(hits.map((h) => h.line)).toEqual([6, 10])
  })

  it("measureDeadExports detects unreferenced exports and validateDeadExportsRatchet blocks regressions (including testOnlyTotal)", () => {
    const dir = mkdtempSync(join(tmpdir(), "dead-exp-"))
    try {
      mkdirSync(join(dir, "src", "lib"), { recursive: true })
      writeFileSync(
        join(dir, "src", "lib", "a.ts"),
        `export const USED = 1\nexport function unusedFn() { return 2 }\nexport type PureType = string\n`,
      )
      writeFileSync(
        join(dir, "src", "lib", "b.ts"),
        `import { USED } from "./a"\nexport const B = USED + 1\n`,
      )
      const measured = measureDeadExports(dir)
      expect(measured.files["src/lib/a.ts"]).toEqual(["unusedFn"])
      expect(measured.files["src/lib/b.ts"]).toEqual(["B"])

      const regressed = validateDeadExportsRatchet(measured, {
        version: 2,
        total: 1,
        testOnlyTotal: 0,
        files: { "src/lib/a.ts": ["unusedFn"] },
      })
      expect(regressed.ok).toBe(false)
      expect(regressed.details.some((d) => d.includes("src/lib/b.ts"))).toBe(true)

      const testOnlyRegressed = validateDeadExportsRatchet(
        { total: 0, testOnlyTotal: 5, files: {} },
        { version: 2, total: 0, testOnlyTotal: 4, files: {} },
      )
      expect(testOnlyRegressed.ok).toBe(false)
      expect(testOnlyRegressed.details.some((d) => d.includes("仅测试引用导出总数回涨"))).toBe(true)

      const improved = validateDeadExportsRatchet(
        { total: 1, testOnlyTotal: 2, files: { "src/lib/a.ts": ["unusedFn"] } },
        { version: 2, total: 2, testOnlyTotal: 3, files: { "src/lib/a.ts": ["unusedFn"], "src/lib/b.ts": ["B"] } },
      )
      expect(improved.ok).toBe(true)
      expect(improved.decreased.length).toBeGreaterThanOrEqual(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("extractActiveClaudeAnchors handles #symbol, directories, brace aliases, markdown links, and skips future/retired markers", () => {
    const md = `
## 主链文件锚点
- \`src/lib/a.ts#fn()\`（原 \`src/lib/old.ts\` 已退役）
- \`src/lib/{b,c}.ts\`
- \`src/test-helpers/\`
- \`@/lib/novel/{pipeline,host-port}\`
- [Arch](docs/ARCHITECTURE.md#section)
## 条件性目标锚点（当前不存在）
- \`src-tauri/src/future_only.rs\`
`
    expect(extractActiveClaudeAnchors(md, "CLAUDE.md")).toEqual({
      paths: ["docs/ARCHITECTURE.md", "src/lib/a.ts", "src/lib/b.ts", "src/lib/c.ts", "src/test-helpers/"],
      aliases: ["src/lib/novel/host-port", "src/lib/novel/pipeline"],
      lineRefs: [],
    })

    const dir = mkdtempSync(join(tmpdir(), "claude-anc-"))
    try {
      mkdirSync(join(dir, "src", "lib", "novel", "pipeline"), { recursive: true })
      mkdirSync(join(dir, "docs"), { recursive: true })
      writeFileSync(
        join(dir, "src", "lib", "a.ts"),
        `${Array.from({ length: 25 }, (_, i) => `// line ${i + 1}`).join("\n")}\n`,
      )
      writeFileSync(join(dir, "src", "lib", "novel", "pipeline", "index.ts"), "")
      writeFileSync(join(dir, "src", "lib", "novel", "host-port.ts"), "")
      writeFileSync(
        join(dir, "CLAUDE.md"),
        "## Active\n`src/lib/a.ts#fn()` `@/lib/novel/{pipeline,host-port}` `src/lib/missing.ts` `src/missing-dir/`\n",
      )
      writeFileSync(join(dir, "docs", "ARCHITECTURE.md"), "[CLAUDE](../CLAUDE.md)\n")
      writeFileSync(join(dir, "README.md"), "`src/lib/a.ts:10-20` `src/lib/a.ts:26` `src/lib/readme-missing.ts`\n")
      const res = runClaudeAnchorsCheck(dir)
      expect(res.ok).toBe(false)
      expect(res.missing).toEqual([
        "CLAUDE.md: src/lib/missing.ts",
        "CLAUDE.md: src/missing-dir/",
        "README.md: src/lib/readme-missing.ts",
        "README.md: src/lib/a.ts:26 (line range out of bounds; file has 25 lines)",
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
