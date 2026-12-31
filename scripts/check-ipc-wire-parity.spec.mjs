// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  findRawInvokeViolationsInSource,
  parseTsDeclarations,
  parseTsInterfaces,
  resolveEffectiveFields,
  runIpcWireParityCheck,
  scanRustFlattenedStructs,
} from "./check-ipc-wire-parity.mjs"

describe("check-ipc-wire-parity.mjs (Rust<->TS wire contract parity guard)", () => {
  it("resolves extends chains, nested inline object fields, and export type Partial/intersection DTOs via TS Compiler API", () => {
    const map = parseTsDeclarations(`
      export interface BaseDto {
        "profile": string
        "configPath": string
      }
      export interface NestedDto extends BaseDto {
        "meta": { "nestedKey": string; "count": number }
        "registered": boolean
      }
      export type OptionalFlattenedDto = Partial<BaseDto> & {
        "extra": string
      }
      export type UnionEnum = "a" | "b"
    `)
    expect(map.get("NestedDto")?.kind).toBe("interface")
    expect(map.get("OptionalFlattenedDto")?.kind).toBe("type")
    expect(map.get("UnionEnum")?.kind).toBe("type")
    expect(map.get("UnionEnum")?.isObjectLike).toBe(false)

    // 嵌套内联对象不能导致后续顶层属性被提前截断
    const nestedFields = resolveEffectiveFields("NestedDto", map)
    expect([...nestedFields.keys()].sort()).toEqual(["configPath", "meta", "profile", "registered"])

    // export type + Partial<Base> & { ... } 必须正确展开所有字段并标记继承字段为可选
    const flatFields = resolveEffectiveFields("OptionalFlattenedDto", map)
    expect([...flatFields.keys()].sort()).toEqual(["configPath", "extra", "profile"])
    expect(flatFields.get("profile")?.optional).toBe(true)
    expect(flatFields.get("extra")?.optional).toBe(false)

    // 兼容旧导出名 parseTsInterfaces
    expect(parseTsInterfaces(`export interface A { x: number }`).has("A")).toBe(true)
  })

  it("detects raw invoke() imports/calls bypassing invokeTyped in production TS sources", () => {
    const badDirect = findRawInvokeViolationsInSource(
      `import { invoke } from "@tauri-apps/api/core"\nexport const run = () => invoke("read_file", { path: "a" })`,
      "src/lib/bad-direct.ts",
    )
    expect(badDirect.length).toBeGreaterThanOrEqual(2)

    const badAlias = findRawInvokeViolationsInSource(
      `import { invoke as rawInvoke } from "@tauri-apps/api/core"\nexport const run = () => rawInvoke("read_file")`,
      "src/lib/bad-alias.ts",
    )
    expect(badAlias.length).toBeGreaterThanOrEqual(2)

    const badNamespace = findRawInvokeViolationsInSource(
      `import * as core from "@tauri-apps/api/core"\nexport const run = () => core.invoke("read_file")`,
      "src/lib/bad-ns.ts",
    )
    expect(badNamespace.length).toBe(1)

    const goodTyped = findRawInvokeViolationsInSource(
      `import { isTauri } from "@tauri-apps/api/core"\nimport { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"\nexport const run = () => (isTauri() ? invokeTyped("app_lock_status") : null)`,
      "src/lib/good-typed.ts",
    )
    expect(goodTyped).toEqual([])
  })

  it("detects all Rust #[serde(flatten)] structs, generated export types, and verifies 0 wire drifts & 0 raw invoke violations", () => {
    const flattened = scanRustFlattenedStructs("src-tauri/src")
    const names = flattened.map((s) => s.structName)
    expect(names).toContain("ProjectAntigravityMcpConfigWriteResult")
    expect(names).toContain("McpTokenRotateResult")

    const result = runIpcWireParityCheck()
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.generatedTypeCount).toBeGreaterThanOrEqual(20)
    expect(result.checkedFlattenCount).toBeGreaterThanOrEqual(2)
    expect(result.checkedWrapperCount).toBeGreaterThanOrEqual(5)
    expect(result.rawInvokeViolations).toBe(0)
  })
})
