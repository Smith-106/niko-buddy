// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
import { describe, expect, it } from "vitest"
import { buildPlan, classifyChangedFiles, deriveRustTestFilters } from "./verify-changed.mjs"

describe("verify-changed: 改动分类、Rust 过滤派生与分阶段门禁规划", () => {
  it("classifyChangedFiles 正确分类 TS / src / spec / Rust / Cargo / docs / graph / generatedInputs / other", () => {
    const classified = classifyChangedFiles([
      "src\\components\\graph\\graph-view.tsx",
      "src/lib/novel/chapter/foo.ts",
      "scripts/verify-changed.spec.mjs",
      "src-tauri/src/mcp/tools/mod.rs",
      "src-tauri/Cargo.toml",
      "docs/issue-triage-rules.md",
      ".github/ISSUE_TEMPLATE/bug_report.yml",
    ])

    expect(classified.ts).toEqual([
      "scripts/verify-changed.spec.mjs",
      "src/components/graph/graph-view.tsx",
      "src/lib/novel/chapter/foo.ts",
    ])
    expect(classified.tsSrc).toEqual([
      "src/components/graph/graph-view.tsx",
      "src/lib/novel/chapter/foo.ts",
    ])
    expect(classified.specs).toEqual(["scripts/verify-changed.spec.mjs"])
    expect(classified.rust).toEqual(["src-tauri/src/mcp/tools/mod.rs"])
    expect(classified.cargoManifest).toEqual(["src-tauri/Cargo.toml"])
    expect(classified.docs).toEqual(["docs/issue-triage-rules.md"])
    expect(classified.graph).toEqual(["src/components/graph/graph-view.tsx"])
    expect(classified.generatedInputs).toEqual([
      "src-tauri/src/mcp/tools/mod.rs",
      "src/lib/novel/chapter/foo.ts",
    ])
    expect(classified.other).toEqual([".github/ISSUE_TEMPLATE/bug_report.yml"])
  })

  it("deriveRustTestFilters 正确映射子模块、mod.rs、去重，并在 lib.rs / tests / Cargo.toml 时回退为 null", () => {
    expect(
      deriveRustTestFilters([
        "src-tauri/src/mcp/tools/mod.rs",
        "src-tauri/src/mcp/tools/mod.rs",
        "src-tauri/src/canon/bitemporal.rs",
      ]),
    ).toEqual(["canon::bitemporal", "mcp::tools"])

    expect(deriveRustTestFilters(["src-tauri/src/lib.rs", "src-tauri/src/canon/a.rs"])).toBeNull()
    expect(deriveRustTestFilters(["src-tauri/src/main.rs"])).toBeNull()
    expect(deriveRustTestFilters(["src-tauri/tests/w4_contract.rs"])).toBeNull()
    expect(deriveRustTestFilters(["src-tauri/build.rs"])).toBeNull()
    expect(deriveRustTestFilters(["src-tauri/Cargo.toml"])).toBeNull()
  })

  it("buildPlan 在仅改 docs 时只安排 consistency", () => {
    const classified = classifyChangedFiles(["docs/issue-triage-rules.md"])
    const plan = buildPlan(classified)

    expect(plan.phases).toHaveLength(1)
    expect(plan.phases[0].id).toBe(1)
    expect(plan.phases[0].tasks.map((t) => t.name)).toEqual(["consistency"])
  })

  it("buildPlan 在同时改 TS、graph 与 Rust 时保证 Phase 3 在 Phase 2 之后且串行分离", () => {
    const classified = classifyChangedFiles([
      "src/components/graph/graph-view.tsx",
      "src-tauri/src/canon/bitemporal.rs",
    ])
    const plan = buildPlan(classified)

    expect(plan.phases.map((p) => p.id)).toEqual([1, 2, 3])
    expect(plan.phases[0].parallel).toBe(true)
    expect(plan.phases[1].parallel).toBe(false)
    expect(plan.phases[1].tasks.map((t) => t.name)).toEqual(["vitest:related", "vitest:graph-view"])
    expect(plan.phases[2].parallel).toBe(false)
    expect(plan.phases[2].rustFilters).toEqual(["canon::bitemporal"])
    expect(plan.phases[2].tasks[1].args).toContain("canon::bitemporal")
  })

  it("buildPlan 尊重 --no-test 与 --no-rust 选项", () => {
    const classified = classifyChangedFiles([
      "src/lib/novel/chapter/foo.ts",
      "src-tauri/src/canon/bitemporal.rs",
    ])
    const plan = buildPlan(classified, { noTest: true, noRust: true })

    expect(plan.phases.map((p) => p.id)).toEqual([1])
  })

  it("buildPlan 在关联单测目标超过阈值时将 Phase 2 标记为 SKIP-LARGE", () => {
    const manyFiles = Array.from({ length: 155 }, (_, i) => `src/lib/novel/mod-${i}.ts`)
    const classified = classifyChangedFiles(manyFiles)
    const plan = buildPlan(classified)
    const testPhase = plan.phases.find((p) => p.id === 2)

    expect(testPhase?.skipReason).toBe("SKIP-LARGE")
    expect(testPhase?.tasks).toEqual([])
    expect(testPhase?.skipMessage).toContain("npm run test:mocks")
  })
})
