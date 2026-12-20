import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  assertReleaseBinaryClean,
  inspectBinaryMcpTestFeatures,
} from "./tauri-desktop-smoke.mjs"

describe("tauri-desktop-smoke production release binary guard (D6.4)", () => {
  it("accepts a clean production release binary containing zero test-bridge markers", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-smoke-clean-"))
    try {
      const bin = join(dir, "niko-buddy.exe")
      writeFileSync(bin, Buffer.from("MZ...Niko Buddy production release binary...com.niko-buddy.app"))
      const res = assertReleaseBinaryClean(bin)
      expect(res.exists).toBe(true)
      expect(res.smokeIdentifier).toBe(false)
      expect(res.mcpBridge).toBe(false)
      expect(res.mcpTestCap).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fails closed when a release binary leaks mcp-bridge, mcp-test-cap, or smoke identifier", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-smoke-leak-"))
    try {
      const leaked = join(dir, "niko-buddy.exe")
      writeFileSync(leaked, Buffer.from("MZ...mcp-bridge...com.niko-buddy.smoke-test..."))
      expect(() => assertReleaseBinaryClean(leaked)).toThrow(/unexpectedly embeds test-only markers/i)

      const inspection = inspectBinaryMcpTestFeatures(leaked)
      expect(inspection.isReady).toBe(true)
      expect(inspection.mcpBridge).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fails closed when target production binary is missing", () => {
    expect(() => assertReleaseBinaryClean(join(tmpdir(), "nonexistent-niko-buddy-release.exe"))).toThrow(
      /not found/i,
    )
  })
})
