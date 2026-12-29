// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, it, expect, vi } from "vitest"
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { JSDOM } from "jsdom"

const EXT_DIR = path.resolve(__dirname)
function loadPopupApi() {
  const source = fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8")
  const mod = { exports: {} as Record<string, unknown> }
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    globalThis: {},
    navigator: { language: "zh-CN" },
    URL,
    Response,
    Headers,
    console,
  })
  vm.runInContext(source, ctx, { filename: "extension/popup.js" })
  return mod.exports
}
const popupApi = loadPopupApi() as {
  DEFAULT_BRIDGE_PORT: number
  STORAGE_KEY_CONFIG: string
  normalizePort: (raw: unknown) => number | null
  buildBridgeBaseUrl: (port: unknown) => string
  buildAuthHeaders: (token: string, includeJson: boolean) => Record<string, string>
  getExtensionId: (chromeApi?: unknown) => string
  loadConfig: (
    chromeApi?: unknown,
    storageOverride?: { get: (keys: string[], cb?: (res: Record<string, unknown>) => void) => unknown },
  ) => Promise<{ port: number; token: string; locale: "zh" | "en" }>
  saveConfig: (
    cfg: { port: number; token: string; locale: "zh" | "en" },
    chromeApi?: unknown,
    storageOverride?: { set: (payload: Record<string, unknown>, cb?: () => void) => unknown },
  ) => Promise<{ port: number; token: string; locale: "zh" | "en" }>
  checkBridgeStatus: (
    fetchFn: typeof fetch,
    cfg: { port: number; token: string },
  ) => Promise<{ connected: boolean; reason: string; statusCode: number }>
  fetchProjects: (
    fetchFn: typeof fetch,
    cfg: { port: number; token: string },
  ) => Promise<Array<{ path: string; name: string; current: boolean }>>
  submitClip: (
    fetchFn: typeof fetch,
    cfg: { port: number; token: string },
    payload: { title: string; url: string; content: string; projectPath: string },
    locale?: "zh" | "en",
  ) => Promise<{ ok: boolean; relativePath?: string; fileName?: string; error?: string }>
  initPopup: (deps: Record<string, unknown>) => Promise<{
    state: {
      connected: boolean
      pairingOpen: boolean
      locale: "zh" | "en"
      port: number
      token: string
      extensionId: string
      extensionIdCopied: boolean
      submitted: boolean
    }
    submit: () => Promise<void>
    savePairing: () => Promise<boolean>
    toggleLocale: () => Promise<void>
    copyExtensionId: () => Promise<boolean>
  }>
}

function createMemoryStorage(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial }
  return {
    store,
    get(keys: string[], cb?: (res: Record<string, unknown>) => void) {
      const result: Record<string, unknown> = {}
      for (const k of keys) {
        if (k in store) result[k] = store[k]
      }
      cb?.(result)
    },
    set(payload: Record<string, unknown>, cb?: () => void) {
      Object.assign(store, payload)
      cb?.()
    },
  }
}

describe("Web Clipper extension security & pairing invariants", () => {
  it("manifest.json declares storage + loopback host_permissions and zero hardcoded legacy port", () => {
    const raw = fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8")
    const manifest = JSON.parse(raw) as {
      permissions: string[]
      host_permissions: string[]
      content_security_policy: { extension_pages: string }
    }
    expect(manifest.permissions).toContain("storage")
    expect(manifest.host_permissions).toEqual(["http://127.0.0.1/*"])
    expect(manifest.content_security_policy.extension_pages).toBe("script-src 'self'; object-src 'self'")
    expect(raw).not.toContain("19827")
  })

  it("popup.html supports dark theme and popup.js / popup.html contain zero unsafe innerHTML sinks", () => {
    const html = fs.readFileSync(path.join(EXT_DIR, "popup.html"), "utf8")
    const js = fs.readFileSync(path.join(EXT_DIR, "popup.js"), "utf8")
    expect(html).toContain("prefers-color-scheme: dark")
    for (const sink of ["innerHTML", "outerHTML", "document.write", "insertAdjacentHTML"]) {
      expect(html).not.toContain(sink)
      expect(js).not.toContain(sink)
    }
    expect(js).not.toContain("19827")
  })

  it("validates loopback ports strictly and builds 127.0.0.1-only URLs", () => {
    expect(popupApi.normalizePort(45871)).toBe(45871)
    expect(popupApi.normalizePort("45900")).toBe(45900)
    expect(popupApi.normalizePort(80)).toBeNull()
    expect(popupApi.normalizePort(70000)).toBeNull()
    expect(popupApi.normalizePort("evil.com")).toBeNull()
    expect(popupApi.buildBridgeBaseUrl(46001)).toBe("http://127.0.0.1:46001")
    expect(popupApi.buildBridgeBaseUrl("invalid")).toBe(`http://127.0.0.1:${popupApi.DEFAULT_BRIDGE_PORT}`)
  })

  it("persists port, Bearer token and locale via storage area", async () => {
    const storage = createMemoryStorage()
    await popupApi.saveConfig({ port: 46123, token: "  tok-secret-1  ", locale: "en" }, undefined, storage)
    const loaded = await popupApi.loadConfig(undefined, storage)
    expect(loaded).toEqual({ port: 46123, token: "tok-secret-1", locale: "en" })
  })

  it("sends Authorization: Bearer header to /clipper/status, /clipper/projects and /clipper/clip", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      calls.push({ url: target, init })
      if (target.endsWith("/clipper/status")) {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
        if (auth !== "Bearer valid-tok") {
          return new Response(JSON.stringify({ ok: false }), { status: 401 })
        }
        return new Response(JSON.stringify({ ok: true, maxBodyBytes: 2097152 }), { status: 200 })
      }
      if (target.endsWith("/clipper/projects")) {
        return new Response(
          JSON.stringify({ ok: true, projects: [{ path: "C:/Novels/Demo", name: "Demo", current: true }] }),
          { status: 200 },
        )
      }
      if (target.endsWith("/clipper/clip")) {
        return new Response(
          JSON.stringify({ ok: true, relativePath: "sources/clipped/20261222-test.md", fileName: "20261222-test.md" }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    }) as unknown as typeof fetch

    // 无 token 时拒绝发起裸请求
    const missing = await popupApi.checkBridgeStatus(fetchMock, { port: 45871, token: "" })
    expect(missing).toEqual({ connected: false, reason: "missing_token", statusCode: 0 })
    expect(calls).toHaveLength(0)

    // 错误 token → unauthorized
    const unauth = await popupApi.checkBridgeStatus(fetchMock, { port: 45871, token: "bad" })
    expect(unauth).toEqual({ connected: false, reason: "unauthorized", statusCode: 401 })

    // 正确 token → connected + projects + clip
    const okStatus = await popupApi.checkBridgeStatus(fetchMock, { port: 45888, token: "valid-tok" })
    expect(okStatus).toEqual({ connected: true, reason: "ok", statusCode: 200 })

    const projects = await popupApi.fetchProjects(fetchMock, { port: 45888, token: "valid-tok" })
    expect(projects).toEqual([{ path: "C:/Novels/Demo", name: "Demo", current: true }])

    const clipRes = await popupApi.submitClip(
      fetchMock,
      { port: 45888, token: "valid-tok" },
      { title: "长篇设定", url: "https://example.com/lore", content: "# 正文", projectPath: "C:/Novels/Demo" },
      "zh",
    )
    expect(clipRes).toEqual({
      ok: true,
      relativePath: "sources/clipped/20261222-test.md",
      fileName: "20261222-test.md",
    })
    expect(calls.every((c) => c.url.startsWith("http://127.0.0.1:"))).toBe(true)
  })

  it("drives end-to-end popup flow: pairing panel -> connect -> bilingual toggle -> clip submit", async () => {
    const html = fs.readFileSync(path.join(EXT_DIR, "popup.html"), "utf8")
    const dom = new JSDOM(html, { url: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html" })
    const doc = dom.window.document
    const storage = createMemoryStorage()

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
      if (auth !== "Bearer my-live-token") {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 })
      }
      if (target.endsWith("/clipper/status")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (target.endsWith("/clipper/projects")) {
        return new Response(
          JSON.stringify({ ok: true, projects: [{ path: "C:/Novels/Book1", name: "Book1", current: true }] }),
          { status: 200 },
        )
      }
      if (target.endsWith("/clipper/clip")) {
        return new Response(
          JSON.stringify({ ok: true, relativePath: "sources/clipped/clip.md", fileName: "clip.md" }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    }) as unknown as typeof fetch

    const ctrl = await popupApi.initPopup({
      document: doc,
      fetch: fetchMock,
      storage,
      extractTab: async () => ({
        tabTitle: "世界观考据资料",
        title: "世界观考据资料",
        url: "https://example.com/archive/1",
        excerpt: "",
        content: "# 考据\n\n长安坊市分布。",
        usedFallback: false,
      }),
    })

    // 未配对时自动展开配对面板并禁用投递按钮
    expect(ctrl.state.connected).toBe(false)
    expect(ctrl.state.pairingOpen).toBe(true)
    expect((doc.getElementById("clipButton") as HTMLButtonElement).disabled).toBe(true)

    // 填写端口与 Token 并保存配对
    ;(doc.getElementById("portInput") as HTMLInputElement).value = "45871"
    ;(doc.getElementById("tokenInput") as HTMLInputElement).value = "my-live-token"
    const ok = await ctrl.savePairing()
    expect(ok).toBe(true)
    expect(ctrl.state.connected).toBe(true)
    expect(ctrl.state.pairingOpen).toBe(false)
    expect((doc.getElementById("clipButton") as HTMLButtonElement).disabled).toBe(false)

    // 切换中/英双语界面
    await ctrl.toggleLocale()
    expect(ctrl.state.locale).toBe("en")
    expect(doc.documentElement.lang).toBe("en")
    expect(doc.getElementById("clipButton")?.textContent).toBe("Clip to Niko Buddy")

    // 投递剪藏
    await ctrl.submit()
    expect(ctrl.state.submitted).toBe(true)
    expect(doc.getElementById("statusBar")?.getAttribute("data-status")).toBe("success")
    expect(doc.getElementById("statusText")?.textContent).toContain("sources/clipped/clip.md")
  })

  it("displays chrome.runtime.id with one-click copy and surfaces HTTP 403 allowlist guidance", async () => {
    const html = fs.readFileSync(path.join(EXT_DIR, "popup.html"), "utf8")
    const dom = new JSDOM(html, { url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html" })
    const doc = dom.window.document
    const extId = "abcdefghijklmnopabcdefghijklmnop"
    const storage = createMemoryStorage({
      [popupApi.STORAGE_KEY_CONFIG]: { port: 45871, token: "dedicated-clipper-token", locale: "zh" },
    })
    const copiedTexts: string[] = []
    const clipboard = {
      writeText: vi.fn(async (text: string) => {
        copiedTexts.push(text)
      }),
    }
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({ ok: false, error: "forbidden or unregistered origin header" }),
        { status: 403 },
      )
    }) as unknown as typeof fetch

    expect(popupApi.getExtensionId({ runtime: { id: `  ${extId}  ` } })).toBe(extId)
    expect(popupApi.getExtensionId({})).toBe("")

    const probe403 = await popupApi.checkBridgeStatus(fetchMock, {
      port: 45871,
      token: "dedicated-clipper-token",
    })
    expect(probe403).toEqual({ connected: false, reason: "forbidden_origin", statusCode: 403 })

    const ctrl = await popupApi.initPopup({
      document: doc,
      fetch: fetchMock,
      chrome: { runtime: { id: extId } },
      clipboard,
      storage,
      extractTab: async () => ({
        tabTitle: "示例页面",
        title: "示例页面",
        url: "https://example.com/demo",
        excerpt: "",
        content: "正文",
        usedFallback: true,
      }),
    })

    // 403 未登记扩展 ID 时自动展示配对面板与白名单引导，且展示当前扩展 ID 供一键复制
    expect(ctrl.state.connected).toBe(false)
    expect(ctrl.state.pairingOpen).toBe(true)
    expect(doc.getElementById("statusBar")?.getAttribute("data-status")).toBe("error")
    expect(doc.getElementById("statusText")?.textContent).toContain("403")
    expect(doc.getElementById("pairingHint")?.textContent).toContain("Web Clipper")
    expect((doc.getElementById("extensionIdValue") as HTMLInputElement | null)?.value).toBe(extId)

    const copied = await ctrl.copyExtensionId()
    expect(copied).toBe(true)
    expect(copiedTexts).toEqual([extId])
    expect(doc.getElementById("copyExtensionIdBtn")?.textContent).toBe("已复制")

    // 切换英文后同步更新 403 提示与复制状态文案
    await ctrl.toggleLocale()
    expect(doc.getElementById("statusText")?.textContent).toContain("allowlist")
    expect(doc.getElementById("copyExtensionIdBtn")?.textContent).toBe("Copied")
    expect(doc.getElementById("pairingHint")?.textContent).toContain("Web Clipper Token")
  })

  it("defines .mini-btn CSS class, documents dedicated Clipper Token & allowlist, and rejects >2 MiB payload before fetch (#138.8)", async () => {
    const html = fs.readFileSync(path.join(EXT_DIR, "popup.html"), "utf8")
    const readme = fs.readFileSync(path.join(EXT_DIR, "README.md"), "utf8")
    expect(html).toContain(".mini-btn")
    expect(readme).toContain("Clipper Token")
    expect(readme).toContain("白名单")

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch
    const oversizedContent = "a".repeat(2 * 1024 * 1024 + 128)
    const resZh = await popupApi.submitClip(
      fetchMock,
      { port: 45871, token: "dedicated-clipper-token" },
      { title: "超大页面", url: "https://example.com/huge", content: oversizedContent, projectPath: "C:/Novels/Demo" },
      "zh",
    )
    expect(resZh.ok).toBe(false)
    expect(resZh.error).toContain("2 MiB")
    expect(fetchMock).not.toHaveBeenCalled()

    const resEn = await popupApi.submitClip(
      fetchMock,
      { port: 45871, token: "dedicated-clipper-token" },
      { title: "Huge page", url: "https://example.com/huge", content: oversizedContent, projectPath: "C:/Novels/Demo" },
      "en",
    )
    expect(resEn.ok).toBe(false)
    expect(resEn.error).toContain("2 MiB")
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
