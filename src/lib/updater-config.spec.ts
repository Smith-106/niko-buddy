import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "../..")
const tauriConfPath = resolve(repoRoot, "src-tauri/tauri.conf.json")
const mcpTestConfPath = resolve(repoRoot, "scripts/tauri.mcp-test.conf.json")

interface TauriConfShape {
  app?: {
    withGlobalTauri?: boolean
    security?: {
      csp?: string
      assetProtocol?: { enable?: boolean; scope?: string[] }
    }
  }
  bundle?: {
    createUpdaterArtifacts?: unknown
  }
  plugins?: {
    updater?: {
      pubkey?: string
      endpoints?: string[]
    }
  }
}

function readTauriConf(): TauriConfShape {
  return JSON.parse(readFileSync(tauriConfPath, "utf8")) as TauriConfShape
}

describe("tauri.conf.json official-only OTA updater & strict CSP config (P1-3 / D9.4)", () => {
  it("configures official GitHub Releases HTTPS updater endpoint without third-party proxies", () => {
    const conf = readTauriConf()
    const updater = conf.plugins?.updater
    expect(updater).toBeDefined()
    expect(typeof updater?.pubkey).toBe("string")
    expect(updater?.pubkey?.trim().length).toBeGreaterThan(20)

    const endpoints = updater?.endpoints ?? []
    expect(endpoints.length).toBe(1)
    expect(endpoints[0]).toBe(
      "https://github.com/Smith-106/niko-buddy/releases/latest/download/latest.json",
    )

    for (const url of endpoints) {
      expect(url.startsWith("https://")).toBe(true)
      expect(url.endsWith("/latest.json")).toBe(true)
      expect(url).not.toContain("gh-proxy.com")
    }
  })

  it("keeps app.withGlobalTauri strictly false and enforces zero external connect-src in CSP", () => {
    const conf = readTauriConf()
    expect(conf.app?.withGlobalTauri).toBe(false)

    const csp = conf.app?.security?.csp ?? ""
    expect(csp.length).toBeGreaterThan(0)
    expect(csp).toContain("default-src 'self'")
    expect(csp.toLowerCase()).not.toContain("unsafe-eval")
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/i)
    expect(csp).not.toMatch(/script-src[^;]*\*/i)
    // P1-3: WebView connect-src must only permit self + Tauri IPC, never arbitrary http:/https:
    const connectSrcMatch = csp.match(/connect-src([^;]*)/i)
    expect(connectSrcMatch).not.toBeNull()
    const connectSrc = connectSrcMatch![1] ?? ""
    expect(connectSrc).not.toMatch(/(?:^|\s)https:(?:\s|$)/i)
    expect(connectSrc).not.toMatch(/(?:^|\s)http:(?:\s|$)/i)
    expect(connectSrc).toContain("ipc:")
  })

  it("keeps bundle.createUpdaterArtifacts absent in base config and isolates mcp-test overlay", () => {
    const conf = readTauriConf()
    expect(conf.bundle?.createUpdaterArtifacts).toBeUndefined()

    const mcpTest = JSON.parse(readFileSync(mcpTestConfPath, "utf8")) as TauriConfShape
    expect(mcpTest.app?.withGlobalTauri).toBe(true)
    expect(conf.app?.withGlobalTauri).toBe(false)
  })
})
