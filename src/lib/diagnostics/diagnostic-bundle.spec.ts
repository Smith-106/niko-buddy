// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn<() => boolean>(),
  getRecentDiagnosticLogs: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock("@/commands/diagnostics", () => ({
  getRecentDiagnosticLogs: mocks.getRecentDiagnosticLogs,
}))

import { clearRecentLogs, logger } from "@/lib/utils"
import type { HealthReport } from "./health-check"
import {
  buildDiagnosticBundle,
  buildGlobalDiagnosticBundle,
  collectRecentRustDiagnosticLogs,
  previewDiagnosticBundle,
  sanitizeForBundle,
  serializeDiagnosticBundle,
} from "./diagnostic-bundle"

function makeReport(projectPath = "C:/Users/alice/novel-proj"): HealthReport {
  return {
    checkedAt: "2026-12-24T00:00:00.000Z",
    projectPath,
    overall: "healthy",
    items: [
      {
        id: "history",
        status: "healthy",
        objectName: "导出历史",
        evidenceSource: `${projectPath}/.novel/export-history.json`,
        checkedAt: "2026-12-24T00:00:00.000Z",
        userImpact: `路径 ${projectPath}/QM 正常`,
        suggestedAction: "无需操作",
        autoRecoverable: false,
        technicalDetail: `available=3 invalid=1 at ${projectPath}`,
        recoveries: [],
      },
    ],
  }
}

describe("diagnostic-bundle (logs, rust diagnostics, global export)", () => {
  beforeEach(() => {
    clearRecentLogs()
    mocks.isTauri.mockReset()
    mocks.getRecentDiagnosticLogs.mockReset()
  })

  afterEach(() => {
    clearRecentLogs()
    vi.restoreAllMocks()
  })

  it("sanitizeForBundle redacts hyphenated sk- keys, Bearer tokens, URLs and OS user paths", () => {
    const out = sanitizeForBundle(
      "err sk-ant-secret123456 sk-proj-9876543210 Bearer tok_xyz https://api.example.com/v1 /Users/bob/book C:\\Users\\alice\\book",
    )
    expect(out).not.toContain("sk-ant-secret123456")
    expect(out).not.toContain("sk-proj-9876543210")
    expect(out).not.toContain("tok_xyz")
    expect(out).not.toContain("api.example.com")
    expect(out).not.toContain("bob")
    expect(out).not.toContain("alice")
    expect(out).toContain("[url]")
    expect(out).toContain("/Users/[user]/book")
    expect(out).toContain("C:\\Users\\[user]\\book")
  })

  it("SEC-P0-3: completely redacts Authorization Bearer/Basic/Digest, auth/cookie headers, and provider keys with zero token leakage", () => {
    const secrets = [
      "gsk_LiveSecretKey123456",
      "dXNlcjpwYXNz",
      "DigestSecretNonce999",
      "AIzaSyLiveGoogleApiKey1234567890",
      "xAuthSecretValue9876",
      "sid_secret_cookie_val",
      "auth_set_cookie_val",
      "github_pat_11ABCDEF1234567890abcdef",
      "nvapi-LiveNvidiaSecretKey123456",
      "xai-LiveXaiSecretKey123456",
    ]
    const sample = [
      `Authorization: Bearer ${secrets[0]}`,
      `Authorization: Basic ${secrets[1]}`,
      `Proxy-Authorization: Digest ${secrets[2]}`,
      `x-goog-api-key: ${secrets[3]}`,
      `x-auth-token: ${secrets[4]}`,
      `Cookie: sid=${secrets[5]}; theme=dark`,
      `Set-Cookie: session=${secrets[6]}; HttpOnly`,
      `bare keys: ${secrets[7]} ${secrets[8]} ${secrets[9]}`,
    ].join("\n")

    const out = sanitizeForBundle(sample)
    for (const secret of secrets) {
      expect(out, `secret leaked: ${secret}`).not.toContain(secret)
    }
    expect(out).not.toContain("LiveSecretKey")
    expect(out).not.toContain("gsk_")
    expect(out).not.toContain("nvapi-")
    expect(out).not.toContain("xai-")
    expect(out).not.toContain("github_pat_")
    expect(out).toContain("[redacted]")
  })

  it("SEC-07: redacts objectName, PEM private keys, enc::v3/vault refs, and spaced OS home paths", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0\n-----END PRIVATE KEY-----"
    const sample = `${pem}\nenc::v3::cipher123456 vault::llm-key:openai C:\\Users\\John Doe\\book /Users/Jane Smith/notes`
    const out = sanitizeForBundle(sample)
    expect(out).not.toContain("MIIEvQIBADANBgkqhkiG9w0")
    expect(out).not.toContain("enc::v3::")
    expect(out).not.toContain("vault::")
    expect(out).not.toContain("John Doe")
    expect(out).not.toContain("Jane Smith")

    const report = makeReport("C:/Users/John Doe/novel-proj")
    report.items[0].objectName = "项目 C:/Users/John Doe/novel-proj/secret"
    const bundle = buildDiagnosticBundle({
      report,
      appVersion: "2.51.0",
      platform: "win",
      projectMarkers: [],
      run: null,
      exportEntryCount: 0,
    })
    expect(bundle.health[0]?.objectName).not.toContain("John Doe")
  })

  it("buildDiagnosticBundle auto-captures last 80 ring-buffer logs and sanitizes all extended sections", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      for (let i = 0; i < 95; i += 1) {
        logger.warn("llm.client", `msg-${i} https://secret.example.com/${i} C:/Users/alice/novel-proj/ch${i}.md`)
      }
      logger.error("llm.stream", "failed with sk-ant-abcdef1234567890")
    } finally {
      warnSpy.mockRestore()
      errSpy.mockRestore()
    }

    const bundle = buildDiagnosticBundle({
      report: makeReport("C:/Users/alice/novel-proj"),
      appVersion: "2.51.0",
      platform: "Windows C:/Users/alice/app",
      projectMarkers: ["QM/", ".novel/"],
      run: { status: "completed", sessionId: "sess-1", hasCurrentTask: false },
      exportEntryCount: 3,
      rustDiagnostics: {
        os: "windows",
        arch: "x86_64",
        recentPanics: ["[panic_hook] panic at C:/Users/alice/novel-proj/x.rs: sk-proj-999988887777"],
        logLines: ["ERROR call https://internal.example.com Bearer supersecret"],
      },
      updaterStatus: { status: "available", latestVersion: "2.52.0" },
      llmErrorSummary: {
        totalErrors: 2.9,
        byCategory: {
          rate_limit: 2,
          bad_neg: -1,
          bad_nan: Number.NaN,
          "": 5,
        },
      },
    })

    expect(bundle.recentFrontendLogs).toHaveLength(80)
    expect(bundle.recentFrontendLogs?.[0]?.message).toContain("msg-16")
    expect(bundle.recentFrontendLogs?.[79]?.scope).toBe("llm.stream")
    expect(bundle.historyCounts).toEqual({ available: 3, invalid: 1 })
    expect(bundle.updaterStatus).toEqual({ status: "available", latestVersion: "2.52.0" })
    expect(bundle.llmErrorSummary).toEqual({ totalErrors: 2, byCategory: { rate_limit: 2 } })

    const json = serializeDiagnosticBundle(bundle)
    expect(json).not.toContain("alice")
    expect(json).not.toContain("secret.example.com")
    expect(json).not.toContain("internal.example.com")
    expect(json).not.toContain("sk-ant-abcdef1234567890")
    expect(json).not.toContain("sk-proj-999988887777")
    expect(json).not.toContain("supersecret")
    expect(json).toContain("[project]")

    const preview = previewDiagnosticBundle({ bundle, targetPath: "out.json" })
    expect(preview.included).toContain("近期脱敏前端日志（上限 80 条）")
    expect(preview.included).toContain("Rust 后端崩溃摘要与脱敏日志尾部")
    expect(preview.included).toContain("应用更新检查状态摘要")
    expect(preview.included).toContain("LLM 错误分类计数摘要")
  })

  it("buildDiagnosticBundle honors explicit recentFrontendLogs override and sanitizes invalid totalErrors", () => {
    const bundle = buildDiagnosticBundle({
      report: makeReport("C:/proj"),
      appVersion: "2.51.0",
      platform: "win",
      projectMarkers: [],
      run: null,
      exportEntryCount: 0,
      recentFrontendLogs: [
        { ts: "2026-12-24T00:00:00Z", level: "error", scope: "agent", message: "path C:/proj/ch1.md" },
      ],
      updaterStatus: { status: "idle" },
      llmErrorSummary: { totalErrors: -5, byCategory: { timeout: 1.7 } },
    })
    expect(bundle.recentFrontendLogs).toEqual([
      { ts: "2026-12-24T00:00:00Z", level: "error", scope: "agent", message: "path [project]/ch1.md" },
    ])
    expect(bundle.updaterStatus).toEqual({ status: "idle" })
    expect(bundle.llmErrorSummary).toEqual({ totalErrors: 0, byCategory: { timeout: 1 } })
  })

  it("buildGlobalDiagnosticBundle produces a project-less redacted bundle", () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
    try {
      logger.info("startup", "booted from /home/charlie/app")
    } finally {
      infoSpy.mockRestore()
    }

    const bundle = buildGlobalDiagnosticBundle({
      appVersion: "2.51.0",
      platform: "Linux /home/charlie",
      rustDiagnostics: {
        os: "linux",
        arch: "x86_64",
        recentPanics: ["[panic_hook] at /home/charlie/main.rs"],
        logLines: ["WARN token=my-secret-value"],
      },
      updaterStatus: { status: "idle" },
      llmErrorSummary: { totalErrors: 1, byCategory: { timeout: 1 } },
    })

    expect(bundle.schema).toBe("niko-buddy/diagnostic-bundle@1")
    expect(bundle.project).toEqual({ present: false, markers: [] })
    expect(bundle.health).toEqual([])
    expect(bundle.run).toBeNull()
    expect(bundle.historyCounts).toEqual({})
    expect(bundle.exportEntryCount).toBe(0)
    expect(bundle.recentFrontendLogs).toHaveLength(1)

    const json = serializeDiagnosticBundle(bundle)
    expect(json).not.toContain("charlie")
    expect(json).not.toContain("my-secret-value")
  })

  it("buildGlobalDiagnosticBundle supports minimal input without optional fields", () => {
    const bundle = buildGlobalDiagnosticBundle({
      appVersion: "2.51.0",
      platform: "browser",
      recentFrontendLogs: [],
    })
    expect(bundle.rustDiagnostics).toBeUndefined()
    expect(bundle.updaterStatus).toBeUndefined()
    expect(bundle.llmErrorSummary).toBeUndefined()
    const preview = previewDiagnosticBundle({ bundle, targetPath: "global.json" })
    expect(preview.included).not.toContain("近期脱敏前端日志（上限 80 条）")
    expect(preview.included).not.toContain("Rust 后端崩溃摘要与脱敏日志尾部")
  })

  it("collectRecentRustDiagnosticLogs returns null outside Tauri without calling IPC", async () => {
    mocks.isTauri.mockReturnValue(false)
    const res = await collectRecentRustDiagnosticLogs(50)
    expect(res).toBeNull()
    expect(mocks.getRecentDiagnosticLogs).not.toHaveBeenCalled()
  })

  it("collectRecentRustDiagnosticLogs returns Rust response inside Tauri", async () => {
    mocks.isTauri.mockReturnValue(true)
    const payload = {
      appVersion: "2.51.0",
      os: "windows",
      arch: "x86_64",
      recentPanics: ["panic-1"],
      logLines: ["log-1"],
    }
    mocks.getRecentDiagnosticLogs.mockResolvedValueOnce(payload)
    const res = await collectRecentRustDiagnosticLogs(120)
    expect(mocks.getRecentDiagnosticLogs).toHaveBeenCalledWith(120)
    expect(res).toEqual(payload)
  })

  it("collectRecentRustDiagnosticLogs logs console.warn and returns null on IPC error", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getRecentDiagnosticLogs.mockRejectedValueOnce(new Error("app locked"))
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    const res = await collectRecentRustDiagnosticLogs(60)
    expect(res).toBeNull()
    expect(warnSpy).toHaveBeenCalledWith(
      "[diagnostic-bundle] Failed to collect recent Rust diagnostic logs:",
      "app locked",
    )
  })
})
