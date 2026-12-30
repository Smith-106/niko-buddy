// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  parseTsInterfaces,
  resolveEffectiveFields,
  runIpcWireParityCheck,
  scanRustFlattenedStructs,
} from "./check-ipc-wire-parity.mjs"

describe("check-ipc-wire-parity.mjs (Rust<->TS wire contract parity guard)", () => {
  it("resolves extends chains into effective flattened field sets", () => {
    const map = parseTsInterfaces(`
      export interface BaseDto {
        "profile": string
        "configPath": string
      }
      export interface ChildDto extends BaseDto {
        "registered": boolean
      }
    `)
    const fields = resolveEffectiveFields("ChildDto", map)
    expect([...fields.keys()].sort()).toEqual(["configPath", "profile", "registered"])
  })

  it("detects all Rust #[serde(flatten)] structs and verifies 0 wire drifts against generated & wrapper DTOs", () => {
    const flattened = scanRustFlattenedStructs("src-tauri/src")
    const names = flattened.map((s) => s.structName)
    expect(names).toContain("ProjectAntigravityMcpConfigWriteResult")
    expect(names).toContain("McpTokenRotateResult")

    const result = runIpcWireParityCheck()
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.checkedFlattenCount).toBeGreaterThanOrEqual(2)
    expect(result.checkedWrapperCount).toBeGreaterThanOrEqual(5)
  })
})
