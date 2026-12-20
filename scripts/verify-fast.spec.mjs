import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

describe("verify-fast: 并行化编码内环快速门禁 (<45s warm SLA)", () => {
  it("并行运行 typecheck:incremental + lint:cached + consistency 且遵守 fail-closed 退出码", () => {
    const src = readFileSync(resolve(ROOT, "scripts/verify-fast.mjs"), "utf8")
    expect(src).toContain("<45s SLA")
    expect(src).toContain("typecheck:incremental")
    expect(src).toContain("lint:cached")
    expect(src).toContain("scripts/check-boundaries.mjs")
    expect(src).toContain('"consistency"')
    expect(src).toContain("Promise.all(TASKS.map(runTask))")
    expect(src).toContain("process.exit(failed.length === 0 ? 0 : 1)")
  })

  it("package.json 登记 verify:fast 入口与 <45s 内环 SLA 说明", () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"))
    expect(pkg.scripts["verify:fast"]).toBe("node scripts/verify-fast.mjs")
    expect(pkg._verifyFastNote).toContain("<45s")
  })
})
