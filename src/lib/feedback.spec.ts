import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(),
  tauriFetch: vi.fn(),
  getRecentDiagnosticLogs: vi.fn(),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual, isTauri: () => mocks.isTauri() 
  }
})
vi.mock("@/commands/diagnostics", () => ({
  getRecentDiagnosticLogs: mocks.getRecentDiagnosticLogs,
}))
vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
    getTauriPluginFetch: vi.fn(async () => mocks.tauriFetch),
  }
})

import { clearRecentLogs, logger } from "@/lib/utils"
import {
  collectFeedbackDiagnosticSummary,
  submitFeedback,
  type FeedbackInput,
} from "./feedback"

const fetchSpy = vi.fn()

function validInput(): FeedbackInput {
  return { type: "bug", message: "  发现一个问题  ", contact: " user@example.com " }
}

beforeEach(() => {
  clearRecentLogs()
  fetchSpy.mockReset()
  mocks.isTauri.mockReset()
  mocks.tauriFetch.mockReset()
  mocks.getRecentDiagnosticLogs.mockReset()
  vi.stubGlobal("fetch", fetchSpy)
})

afterEach(() => {
  clearRecentLogs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("submitFeedback", () => {
  it("rejects empty messages after trimming", async () => {
    await expect(submitFeedback({ type: "bug", message: "   " })).rejects.toThrow("请输入反馈内容")
    await expect(submitFeedback({ type: "bug", message: "" })).rejects.toThrow("请输入反馈内容")
  })

  it("rejects messages longer than 3000 characters", async () => {
    await expect(
      submitFeedback({ type: "bug", message: "x".repeat(3001) }),
    ).rejects.toThrow("反馈内容不能超过 3000 字")
  })

  it("accepts a message of exactly 3000 characters", async () => {
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    await expect(submitFeedback({ type: "bug", message: "x".repeat(3000) })).resolves.toBeUndefined()
  })

  it("rejects contact strings longer than 200 characters", async () => {
    await expect(
      submitFeedback({ type: "suggestion", message: "ok", contact: "c".repeat(201) }),
    ).rejects.toThrow("联系方式不能超过 200 字")
  })

  it("posts trimmed feedback with app version and user agent in non-Tauri mode", async () => {
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))

    await submitFeedback(validInput())

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://niko-buddy-analytics.niko-buddy.workers.dev/feedback")
    expect(init.method).toBe("POST")
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json")
    const body = JSON.parse(String(init.body))
    expect(body).toMatchObject({
      type: "bug",
      message: "发现一个问题",
      contact: "user@example.com",
      appVersion: expect.any(String),
      userAgent: expect.any(String),
    })
  })

  it("posts an empty user agent when navigator is unavailable", async () => {
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
    vi.stubGlobal("navigator", undefined)

    await submitFeedback(validInput())

    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))
    expect(body.userAgent).toBe("")
  })

  it("throws when the server responds non-OK", async () => {
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response("oops", { status: 500 }))
    await expect(submitFeedback(validInput())).rejects.toThrow("反馈提交失败，请稍后再试")
  })

  it("uses the Tauri HTTP plugin inside Tauri", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.tauriFetch.mockResolvedValue(new Response(null, { status: 200 }))

    await submitFeedback(validInput())

    expect(mocks.tauriFetch).toHaveBeenCalledTimes(1)
    expect(mocks.tauriFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ method: "POST" }),
    )
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("falls back to fetch when the Tauri plugin fails", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.tauriFetch.mockRejectedValue(new Error("plugin crash"))
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))

    await submitFeedback(validInput())

    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it("does not fall back to globalThis.fetch when SEC-02 blocks sendWithTauri", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.tauriFetch.mockRejectedValue(new Error("[SEC-02] Blocked redirect to http://127.0.0.1"))

    await expect(submitFeedback(validInput())).rejects.toThrow("[SEC-02] Blocked redirect")
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("SEC-P0-1: does not fall back to globalThis.fetch when [SEC-AIRGAP] blocks sendWithTauri", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.tauriFetch.mockRejectedValue(
      new Error("[SEC-AIRGAP] Outbound request blocked while air-gap mode is active"),
    )

    await expect(submitFeedback(validInput())).rejects.toThrow("[SEC-AIRGAP]")
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("surfaces a combined error when both Tauri and fetch fail", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.tauriFetch.mockRejectedValue(new Error("plugin crash"))
    fetchSpy.mockRejectedValue(new Error("network down"))

    await expect(submitFeedback(validInput())).rejects.toThrow("请检查网络后重试：plugin crash")
  })

  it("stringifies non-Error tauri failures", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.tauriFetch.mockRejectedValue("plugin exploded")
    fetchSpy.mockRejectedValue(new Error("network down"))

    await expect(submitFeedback(validInput())).rejects.toThrow("请检查网络后重试：plugin exploded")
  })

  it("surfaces error when Tauri fails and globalThis.fetch is unavailable", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.tauriFetch.mockRejectedValue(new Error("plugin unavailable"))
    vi.stubGlobal("fetch", undefined)

    await expect(submitFeedback(validInput())).rejects.toThrow("请检查网络后重试：plugin unavailable")
  })

  it("omits diagnosticSummary when not provided or explicitly null", async () => {
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))

    await submitFeedback({ ...validInput(), diagnosticSummary: null })

    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))
    expect(body).not.toHaveProperty("diagnosticSummary")
  })

  it("includes sanitized diagnosticSummary only when explicitly passed", async () => {
    mocks.isTauri.mockReturnValue(false)
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))

    await submitFeedback({
      ...validInput(),
      diagnosticSummary: {
        appVersion: "2.51.0 C:/Users/alice/app",
        platform: "windows/x86_64 sk-ant-1234567890",
        recentPanicCount: 2.8,
        recentErrorCount: -3,
        errorCategories: {
          llm: 4,
          "bad key/path": 1,
          zero: 0,
          neg: -2,
          nan: Number.NaN,
        },
        hasOpenProject: true,
      },
    })

    const rawBody = String(fetchSpy.mock.calls[0]?.[1]?.body)
    expect(rawBody).not.toContain("alice")
    expect(rawBody).not.toContain("sk-ant-1234567890")
    const body = JSON.parse(rawBody)
    expect(body.diagnosticSummary).toEqual({
      appVersion: "2.51.0 C:/Users/[user]/app",
      platform: "windows/x86_64 [redacted]",
      recentPanicCount: 2,
      recentErrorCount: 0,
      errorCategories: {
        llm: 4,
        bad_key_path: 1,
      },
      hasOpenProject: true,
    })
  })
})

describe("collectFeedbackDiagnosticSummary", () => {
  it("aggregates counts and categories with Rust diagnostics in Tauri mode without leaking prose or secrets", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getRecentDiagnosticLogs.mockResolvedValueOnce({
      appVersion: "2.51.0",
      os: "windows",
      arch: "x86_64",
      recentPanics: ["panic-1", "panic-2"],
      logLines: ["INFO secret prose should never appear"],
    })
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      logger.warn("llm.client", "warn should not be counted")
      logger.error("global.error", "uncaught crash in C:/Users/alice/chapter-001.md")
      logger.error("llm.provider", "rate limit 429")
      logger.error("misc", "provider overloaded")
      logger.error("mcp.bridge", "cli exited")
      logger.error("fs.backup", "write failed")
      logger.error("vault.auth", "locked")
      logger.error("misc2", "401 unauthorized")
      logger.error("updater", "signature mismatch")
      logger.error("http.proxy", "connect refused")
      logger.error("ui.panel", "unexpected render issue")
    } finally {
      errSpy.mockRestore()
      warnSpy.mockRestore()
    }

    const summary = await collectFeedbackDiagnosticSummary({ hasOpenProject: true })
    expect(mocks.getRecentDiagnosticLogs).toHaveBeenCalledWith(20)
    expect(summary).toEqual({
      appVersion: expect.any(String),
      platform: "windows/x86_64",
      recentPanicCount: 2,
      recentErrorCount: 10,
      errorCategories: {
        uncaught: 1,
        llm: 2,
        integration: 1,
        storage: 1,
        auth: 2,
        updater: 1,
        network: 1,
        other: 1,
      },
      hasOpenProject: true,
    })
    const serialized = JSON.stringify(summary)
    expect(serialized).not.toContain("alice")
    expect(serialized).not.toContain("chapter-001")
    expect(serialized).not.toContain("secret prose")
  })

  it.each([
    [{ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" }, "windows"],
    [{ platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" }, "macos"],
    [{ platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux)" }, "linux"],
    [{ platform: "", userAgent: "CustomAgent/1.0" }, "unknown"],
    [undefined, "unknown"],
  ])("resolves coarse platform in non-Tauri mode: %j -> %s", async (navValue, expected) => {
    mocks.isTauri.mockReturnValue(false)
    vi.stubGlobal("navigator", navValue)

    const summary = await collectFeedbackDiagnosticSummary({ hasOpenProject: false })
    expect(summary.platform).toBe(expected)
    expect(summary.recentPanicCount).toBe(0)
    expect(summary.recentErrorCount).toBe(0)
    expect(summary.errorCategories).toEqual({})
    expect(summary.hasOpenProject).toBe(false)
  })
})
