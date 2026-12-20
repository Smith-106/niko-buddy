// @vitest-environment node
import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  buildRedactedDiagnosticBundle,
  computeSha256HexSync,
  DiagnosticBundleAuthorizationError,
  NOVEL_DIAGNOSTIC_BUNDLE_SCHEMA,
} from "./diagnostic-bundle"
import { PipelineTimingCollector, recordStartupPhaseTiming } from "../pipeline/pipeline-concurrency"

describe("diagnostic-bundle (P1-2 User-Authorized Fail-Closed Redacted Bundle)", () => {
  it("fail-closed：未提供 userAuthorized === true 时严格拒绝构建", () => {
    expect(() => buildRedactedDiagnosticBundle({ userAuthorized: false })).toThrowError(
      DiagnosticBundleAuthorizationError,
    )
    expect(() => buildRedactedDiagnosticBundle({} as never)).toThrowError(DiagnosticBundleAuthorizationError)
    expect(() => buildRedactedDiagnosticBundle({ userAuthorized: "true" } as never)).toThrowError(
      DiagnosticBundleAuthorizationError,
    )
  })

  it("彻底遮蔽 sk-*, Bearer *, AIza*, ghp_*, x-api-key, token= 及 OS 用户家目录路径", () => {
    const bundle = buildRedactedDiagnosticBundle({
      userAuthorized: true,
      generatedAt: "2026-12-03T12:00:00.000Z",
      configSummary: {
        apiKey: "sk-proj-secret1234567890",
        "x-api-key": "top-secret-header",
        authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload123456.sig789",
        envSecrets: {
          OPENAI_KEY: "sk-ant-9876543210",
          GOOGLE_KEY: "AIzaSyDummyGoogleKey123456789",
          GITHUB_TOKEN: "ghp_1234567890abcdef1234",
        },
        endpointNote:
          "header Authorization: Bearer tok_secret_abc x-api-key: rawHeaderSecret token=qsToken999 sk-live123456 AIzaSyInlineKey123456 ghp_inlineToken123456",
        winHome: "C:\\Users\\niko\\Documents\\novel-project\\book.json",
        macHome: "/Users/niko/Library/Application Support/niko-buddy",
        linuxHome: "/home/alice/workspaces/hub",
      },
      doctorExtras: {
        canonDualWriteEnabled: true,
        ftsIndexReady: true,
        lastError: "failed reading C:\\Users\\niko\\.novel\\status.json with token=abc123xyz",
      },
    })

    expect(bundle.schemaVersion).toBe(NOVEL_DIAGNOSTIC_BUNDLE_SCHEMA)
    expect(bundle.authorizedByUser).toBe(true)
    expect(bundle.redactedFieldsCount).toBeGreaterThanOrEqual(10)

    const serialized = JSON.stringify(bundle)
    for (const leaked of [
      "sk-proj-secret1234567890",
      "sk-ant-9876543210",
      "sk-live123456",
      "top-secret-header",
      "eyJhbGciOiJIUzI1NiJ9",
      "tok_secret_abc",
      "rawHeaderSecret",
      "qsToken999",
      "abc123xyz",
      "AIzaSyDummyGoogleKey123456789",
      "AIzaSyInlineKey123456",
      "ghp_1234567890abcdef1234",
      "ghp_inlineToken123456",
      "C:\\\\Users\\\\niko",
      "/Users/niko",
      "/home/alice",
    ]) {
      expect(serialized).not.toContain(leaked)
    }

    expect(bundle.payload.configSummary?.winHome).toBe("<USER_HOME>\\Documents\\novel-project\\book.json")
    expect(bundle.payload.configSummary?.macHome).toBe("<USER_HOME>/Library/Application Support/niko-buddy")
    expect(bundle.payload.configSummary?.linuxHome).toBe("<USER_HOME>/workspaces/hub")
    expect(bundle.payload.configSummary?.endpointNote).toContain("Bearer [REDACTED]")
    expect(bundle.payload.configSummary?.endpointNote).toContain("x-api-key=[REDACTED]")
    expect(bundle.payload.configSummary?.endpointNote).toContain("token=[REDACTED]")
    expect(bundle.payload.doctorExtras?.lastError).toContain("<USER_HOME>\\.novel\\status.json")
    expect(bundle.payload.doctorExtras?.lastError).toContain("token=[REDACTED]")
  })

  it("严格剔除原始章节正文、草稿内容与提示词，仅保留计数与统计元数据", () => {
    const secretProse = "雨夜旧屋的秘密：主角推开尘封木门，发现了第二把带血的锈钥匙。"
    const bundle = buildRedactedDiagnosticBundle({
      userAuthorized: true,
      rawProse: secretProse,
      doctorExtras: {
        translationDraftCount: 2,
        budgetTotals: { tokenCost: 450, latencyMs: 180, entries: 3 },
      },
      snapshotSummary: {
        chapterNumber: 3,
        wordCount: 3120,
        content: secretProse,
        draftContent: "草稿未公开正文",
        finalContent: "终稿未公开正文",
        taskBrief: "机密任务书文本",
        userRequest: "用户的原始小说创作提示",
        outline: "机密大纲设定",
        soulDoc: "书魂私有文本",
      },
    } as never)

    const serialized = JSON.stringify(bundle)
    expect(serialized).not.toContain(secretProse)
    expect(serialized).not.toContain("草稿未公开正文")
    expect(serialized).not.toContain("终稿未公开正文")
    expect(serialized).not.toContain("机密任务书文本")
    expect(serialized).not.toContain("用户的原始小说创作提示")
    expect(serialized).not.toContain("机密大纲设定")
    expect(serialized).not.toContain("书魂私有文本")
    expect(bundle.payload.doctorExtras?.translationDraftCount).toBe(2)
    expect(bundle.payload.snapshotSummary).toEqual({ chapterNumber: 3, wordCount: 3120 })
    expect(bundle.payload.metadata.excludedCategories).toContain("raw_chapter_prose")
  })

  it("计算与 Node crypto 一致的确定性 SHA-256 摘要，并正确汇总 opt-in startupTimings", () => {
    expect(computeSha256HexSync("niko-buddy:中文校验")).toBe(
      createHash("sha256").update("niko-buddy:中文校验", "utf8").digest("hex"),
    )

    let t = 1000
    const collector = new PipelineTimingCollector({ enabled: true, now: () => t })
    recordStartupPhaseTiming(collector, "boot", 1000, 1045)
    t = 1100
    collector.recordPhase("context", 1045, 1100, { chapterNumber: 1 })
    const timings = collector.snapshot()

    const bundleA = buildRedactedDiagnosticBundle({
      userAuthorized: true,
      generatedAt: "2026-12-03T00:00:00.000Z",
      doctorExtras: { b: 2, a: 1 },
      startupTimings: timings,
    })
    const bundleB = buildRedactedDiagnosticBundle({
      userAuthorized: true,
      generatedAt: "2026-12-03T09:99:99.000Z",
      doctorExtras: { a: 1, b: 2 },
      startupTimings: timings,
    })

    expect(bundleA.payload.startupTimings?.totalDurationMs).toBe(100)
    expect(bundleA.payload.metadata.payloadSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(bundleA.payload.metadata.payloadSha256).toBe(bundleB.payload.metadata.payloadSha256)
    expect(bundleA.payload.metadata.payloadBytes).toBe(bundleB.payload.metadata.payloadBytes)
    expect(bundleA.payload.metadata.payloadBytes).toBeGreaterThan(0)
  })

  it("遮蔽带引号 JSON/KV 凭据与转义引号凭据（含非 sk-/eyJ 自定义密钥）", () => {
    const bundle = buildRedactedDiagnosticBundle({
      userAuthorized: true,
      configSummary: {
        rawJsonHeader: '{"x-api-key": "my_custom_key_123", "model": "gpt-4o"}',
        singleQuotedAuth: "'authorization': 'Basic dXNlcjpwYXNz'",
        kvQuotedNote: 'api_key="my_secret_value" other=keep_me',
        quotedFields: '{"token": "tok_custom_777", "secret": "sec_custom_888", "password": "pwd with spaces"}',
        quotedBearer: '{"Authorization": "Bearer custom_bearer_xyz"}',
        unquotedBasic: "Authorization: Basic dXNlcjpwYXNz2",
        escapedJson: '{\\"x-api-key\\": \\"escaped_key_999\\"}',
      },
    })

    const serialized = JSON.stringify(bundle)
    for (const leaked of [
      "my_custom_key_123",
      "dXNlcjpwYXNz",
      "dXNlcjpwYXNz2",
      "my_secret_value",
      "tok_custom_777",
      "sec_custom_888",
      "pwd with spaces",
      "custom_bearer_xyz",
      "escaped_key_999",
    ]) {
      expect(serialized).not.toContain(leaked)
    }
    expect(bundle.payload.configSummary?.rawJsonHeader).toContain('"x-api-key": "[REDACTED]"')
    expect(bundle.payload.configSummary?.rawJsonHeader).toContain('"model": "gpt-4o"')
    expect(bundle.payload.configSummary?.singleQuotedAuth).toBe("'authorization': '[REDACTED]'")
    expect(bundle.payload.configSummary?.kvQuotedNote).toBe('api_key="[REDACTED]" other=keep_me')
    expect(bundle.payload.configSummary?.quotedBearer).toBe('{"Authorization": "Bearer [REDACTED]"}')
    expect(bundle.payload.configSummary?.unquotedBasic).toBe("Authorization: [REDACTED]")
  })

  it("遮蔽含空格的用户家目录路径，并保留后续子目录、闭合引号与相邻正文", () => {
    const bundle = buildRedactedDiagnosticBundle({
      userAuthorized: true,
      configSummary: {
        winSpaced: "C:\\Users\\John Doe\\book\\ch1.md",
        winSlashSpaced: "C:/Users/John Doe/book",
        macSpaced: "/Users/John Doe/book",
        linuxSpaced: "/home/john doe/book",
        quotedWinRoot: 'root="C:\\Users\\John Doe"',
        quotedPosixRoot: "home='/home/john doe'",
        inlineNote: "failed reading C:\\Users\\niko with token=abc123",
      },
    })

    const serialized = JSON.stringify(bundle)
    expect(serialized).not.toContain("John Doe")
    expect(serialized).not.toContain("john doe")
    expect(serialized).not.toContain("abc123")
    expect(bundle.payload.configSummary?.winSpaced).toBe("<USER_HOME>\\book\\ch1.md")
    expect(bundle.payload.configSummary?.winSlashSpaced).toBe("<USER_HOME>/book")
    expect(bundle.payload.configSummary?.macSpaced).toBe("<USER_HOME>/book")
    expect(bundle.payload.configSummary?.linuxSpaced).toBe("<USER_HOME>/book")
    expect(bundle.payload.configSummary?.quotedWinRoot).toBe('root="<USER_HOME>"')
    expect(bundle.payload.configSummary?.quotedPosixRoot).toBe("home='<USER_HOME>'")
    expect(bundle.payload.configSummary?.inlineNote).toBe("failed reading <USER_HOME> with token=[REDACTED]")
  })
})
