import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  openUrl: vi.fn(),
  isTauri: vi.fn(),
}))
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: mocks.openUrl }))
vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual, isTauri: mocks.isTauri 
  }
})

const openUrlMock = mocks.openUrl
const isTauriMock = mocks.isTauri

import { isSafeExternalUrl, openExternalUrl } from "./open-external-url"

const originalWindow = globalThis.window

beforeEach(() => {
  vi.clearAllMocks()
  isTauriMock.mockReturnValue(false)
  globalThis.window = { open: vi.fn() } as unknown as Window & typeof globalThis
})

afterEach(() => {
  globalThis.window = originalWindow
})

describe("openExternalUrl", () => {
  it("opens the URL via window.open in a non-Tauri environment", async () => {
    await openExternalUrl("https://example.com/page")
    expect(globalThis.window.open).toHaveBeenCalledWith(
      "https://example.com/page",
      "_blank",
      "noopener,noreferrer",
    )
    expect(openUrlMock).not.toHaveBeenCalled()
  })

  it("uses the Tauri opener plugin when running as a desktop app", async () => {
    isTauriMock.mockReturnValue(true)
    openUrlMock.mockResolvedValue(undefined)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await openExternalUrl("https://example.com")
    expect(openUrlMock).toHaveBeenCalledWith("https://example.com")
    expect(globalThis.window.open).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("falls back to window.open when the Tauri opener rejects", async () => {
    isTauriMock.mockReturnValue(true)
    openUrlMock.mockRejectedValue(new Error("plugin missing"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await openExternalUrl("https://example.com")
    expect(openUrlMock).toHaveBeenCalledWith("https://example.com")
    expect(globalThis.window.open).toHaveBeenCalledWith(
      "https://example.com",
      "_blank",
      "noopener,noreferrer",
    )
    expect(warn).toHaveBeenCalledWith(
      "[openExternalUrl] Tauri opener failed, falling back to window.open:",
      { name: "Error", message: "plugin missing" },
    )
    warn.mockRestore()
  })

  it("sanitizes non-Error rejections when Tauri opener fails", async () => {
    isTauriMock.mockReturnValue(true)
    openUrlMock.mockRejectedValue("opener-unavailable")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await openExternalUrl("https://example.com")
    expect(warn).toHaveBeenCalledWith(
      "[openExternalUrl] Tauri opener failed, falling back to window.open:",
      "opener-unavailable",
    )
    warn.mockRestore()
  })

  it("permits explicit http:// URLs", async () => {
    await openExternalUrl("http://example.com/docs")
    expect(globalThis.window.open).toHaveBeenCalledWith(
      "http://example.com/docs",
      "_blank",
      "noopener,noreferrer",
    )
  })

  it("blocks dangerous or malformed URL schemes before calling opener or window.open", async () => {
    isTauriMock.mockReturnValue(true)
    for (const badUrl of [
      "javascript:alert(1)",
      "file:///C:/Windows/System32/calc.exe",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "not-a-valid-url",
      "   ",
    ]) {
      await expect(openExternalUrl(badUrl)).rejects.toThrow(/openExternalUrl/)
    }
    expect(openUrlMock).not.toHaveBeenCalled()
    expect(globalThis.window.open).not.toHaveBeenCalled()
  })

  it("isSafeExternalUrl accepts only http/https URLs", () => {
    expect(isSafeExternalUrl("https://example.com/a?b=1")).toBe(true)
    expect(isSafeExternalUrl("http://example.com")).toBe(true)
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false)
    expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false)
    expect(isSafeExternalUrl("data:text/html,hi")).toBe(false)
    expect(isSafeExternalUrl("#slug")).toBe(false)
    expect(isSafeExternalUrl("")).toBe(false)
  })
})
