import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { redactLogText as leafRedactLogText } from "./redact-log-text"
import {
  logger,
  setLogTraceId,
  getLogTraceId,
  getRecentLogs,
  clearRecentLogs,
  redactLogText,
  cn,
  pad,
  toErrorMessage,
  uniqueNonEmpty,
  validateSeverity,
} from "./utils"

/**
 * ISS-20260709-019: structured logger tests.
 *
 * Verifies the human-readable console shape (default) + JSON line shape
 * (NOVEL_LOG_JSON=1) + trace-id stamping. PAT-DC1: the logger never
 * introspects Error objects — callers pass already-sanitized strings.
 */
describe("ISS-20260709-019 structured logger", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>
  let warnSpy: ReturnType<typeof vi.spyOn>
  let infoSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    setLogTraceId("")
    clearRecentLogs()
    delete process.env.NOVEL_LOG_JSON
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    infoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("error/warn/info route to the matching console method (human-readable)", () => {
    logger.error("Scope", "boom")
    logger.warn("Scope", "careful")
    logger.info("Scope", "ok")
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy.mock.calls[0][0]).toBe("[Scope] boom")
    expect(warnSpy.mock.calls[0][0]).toBe("[Scope] careful")
    expect(infoSpy.mock.calls[0][0]).toBe("[Scope] ok")
  })

  it("stamps the trace-id when set", () => {
    setLogTraceId("run-42")
    logger.error("Scope", "boom")
    expect(errorSpy.mock.calls[0][0]).toBe("[Scope] [run-42] boom")
  })

  it("appends context as JSON when provided", () => {
    logger.error("Scope", "boom", { chapter: 8, model: "claude" })
    expect(errorSpy.mock.calls[0][0]).toBe('[Scope] boom {"chapter":8,"model":"claude"}')
  })

  it("omits the context suffix when context is empty/undefined", () => {
    logger.error("Scope", "boom", {})
    expect(errorSpy.mock.calls[0][0]).toBe("[Scope] boom")
    logger.error("Scope", "boom")
    expect(errorSpy.mock.calls[1][0]).toBe("[Scope] boom")
  })

  it("emits a JSON line to stderr when NOVEL_LOG_JSON=1", () => {
    process.env.NOVEL_LOG_JSON = "1"
    setLogTraceId("run-42")
    logger.error("Scope", "boom", { chapter: 8 })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    const line = errorSpy.mock.calls[0][0] as string
    const parsed = JSON.parse(line)
    expect(parsed.level).toBe("error")
    expect(parsed.scope).toBe("Scope")
    expect(parsed.traceId).toBe("run-42")
    expect(parsed.message).toBe("boom")
    expect(parsed.context).toEqual({ chapter: 8 })
    expect(typeof parsed.ts).toBe("string")
  })

  it("emits an empty context object in JSON mode when none is given", () => {
    process.env.NOVEL_LOG_JSON = "1"
    // JSON 模式下所有级别统一走 console.error（机器消费单行）
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    logger.warn("Scope", "no-ctx")
    expect(errSpy).toHaveBeenCalledTimes(1)
    const parsed = JSON.parse(errSpy.mock.calls[0][0] as string)
    expect(parsed.level).toBe("warn")
    expect(parsed.context).toEqual({})
    errSpy.mockRestore()
  })

  it("getLogTraceId returns the current trace-id", () => {
    setLogTraceId("run-99")
    expect(getLogTraceId()).toBe("run-99")
  })

  it("AUD-O02: stores bounded ring buffer up to 200 entries and supports clearRecentLogs", () => {
    for (let i = 0; i < 215; i += 1) {
      logger.info("Ring", `entry-${i}`)
    }
    const logs = getRecentLogs()
    expect(logs).toHaveLength(200)
    expect(logs[0]?.message).toBe("entry-15")
    expect(logs[199]?.message).toBe("entry-214")
    clearRecentLogs()
    expect(getRecentLogs()).toHaveLength(0)
  })

  it("AUD-O02: redacts Bearer tokens, API keys, URL userinfo, query secrets, and sensitive context keys", () => {
    const raw = "Authorization: Bearer secret-tok-123 key=sk-ant-1234567890abcd https://user:pw@api.example.com/v1?api_key=abc123&ok=1"
    const clean = redactLogText(raw)
    expect(clean).not.toContain("secret-tok-123")
    expect(clean).not.toContain("sk-ant-1234567890abcd")
    expect(clean).not.toContain("user:pw")
    expect(clean).not.toContain("abc123")
    expect(clean).toContain("ok=1")

    logger.error("Sec", "failed with Bearer super-secret-xyz", {
      apiKey: "sk-live-abcdef123456",
      accessToken: "tok-999",
      maxTokens: 4096,
      endpoint: "https://alice:hunter2@proxy.local/api?token=zzz",
    })
    const emitted = errorSpy.mock.calls[0]?.[0] as string
    expect(emitted).not.toContain("super-secret-xyz")
    expect(emitted).not.toContain("sk-live-abcdef123456")
    expect(emitted).not.toContain("tok-999")
    expect(emitted).not.toContain("hunter2")
    expect(emitted).not.toContain("zzz")
    expect(emitted).toContain('"maxTokens":4096')
    const buffered = getRecentLogs()
    expect(buffered).toHaveLength(1)
    expect(buffered[0]?.context?.apiKey).toBe("***")
    expect(buffered[0]?.context?.maxTokens).toBe(4096)
  })

  it("AUD-O02: redacts Authorization: Basic credentials and preserves JSON delimiters", () => {
    const plain = "Authorization: Basic dXNlcjpwYXNz Proxy-Authorization: Basic YWRtaW46c2VjcmV0=="
    const cleanPlain = redactLogText(plain)
    expect(cleanPlain).toBe("Authorization: Basic *** Proxy-Authorization: Basic ***")
    expect(cleanPlain).not.toContain("dXNlcjpwYXNz")
    expect(cleanPlain).not.toContain("YWRtaW46c2VjcmV0")

    const jsonInput =
      '{"authorization":"Basic dXNlcjpwYXNz","x-api-key":"my-secret-key","url":"https://alice:pw@api.example.com/v1?api_key=abc123&ok=1","email":"u@example.com"}'
    const cleanJson = redactLogText(jsonInput)
    expect(cleanJson).toBe(
      '{"authorization":"Basic ***","x-api-key":"***","url":"https://***@api.example.com/v1?api_key=***&ok=1","email":"u@example.com"}',
    )
    expect(JSON.parse(cleanJson)).toEqual({
      authorization: "Basic ***",
      "x-api-key": "***",
      url: "https://***@api.example.com/v1?api_key=***&ok=1",
      email: "u@example.com",
    })

    const escapedJson = 'body="{\\"authorization\\":\\"Basic dXNlcjpwYXNz\\",\\"x-api-key\\":\\"k-secret\\"}"'
    expect(redactLogText(escapedJson)).toBe(
      'body="{\\"authorization\\":\\"Basic ***\\",\\"x-api-key\\":\\"***\\"}"',
    )

    const bracketed = "[Authorization: Basic dXNlcjpwYXNz], {x-api-key: raw-key}; (Authorization: Bearer tok-1)"
    expect(redactLogText(bracketed)).toBe("[Authorization: Basic ***], {x-api-key: ***}; (Authorization: Bearer ***)")
  })

  it("AUD-O02: preserves [REDACTED] placeholders and keeps redactLogText strictly idempotent", () => {
    const preservedInputs = [
      "Authorization: [REDACTED]",
      "Authorization: Basic [REDACTED]",
      "Authorization: Bearer [REDACTED]",
      "x-api-key: [REDACTED]",
      "Bearer [REDACTED]",
      '{"authorization":"Basic [REDACTED]","x-api-key":"[REDACTED]"}',
      '{"authorization":"Bearer [REDACTED]"}',
      '{"url":"https://[REDACTED]@api.example.com/v1?api_key=[REDACTED]&ok=1"}',
      'body="{\\"authorization\\":\\"Basic [REDACTED]\\"}"',
      "[Authorization: Basic [REDACTED]]",
    ]
    for (const input of preservedInputs) {
      expect(redactLogText(input)).toBe(input)
    }

    const idempotentSamples = [
      ...preservedInputs,
      "Authorization: Basic dXNlcjpwYXNz",
      "Authorization: Bearer tok-1\r\nAuthorization: Basic dXNlcjpwYXNz\r\nx-api-key: raw-secret",
      '{"authorization":"Basic dXNlcjpwYXNz","backup":"Bearer secret-2","x-api-key":"k-9"}',
      '{"url":"https://example.com","email":"user@example.com"}',
      '{"url":"https://user:pw@api.example.com/v1?token=secret123&ok=1"}',
      "Authorization: Basic\nContent-Type: application/json",
      "failed with Bearer super-secret-xyz and sk-ant-1234567890abcd",
    ]
    for (const sample of idempotentSamples) {
      const once = redactLogText(sample)
      const twice = redactLogText(once)
      expect(twice).toBe(once)
    }
  })

  it("STD-002: utils.redactLogText 与零依赖叶子 redact-log-text 共享同一实现且输出完全一致", () => {
    expect(redactLogText).toBe(leafRedactLogText)
    const paritySamples = [
      "Authorization: Bearer secret-tok-123",
      "Authorization: Basic dXNlcjpwYXNz Proxy-Authorization: Basic YWRtaW46c2VjcmV0==",
      '{"authorization":"Basic dXNlcjpwYXNz","x-api-key":"my-secret-key"}',
      "https://alice:pw@api.example.com/v1?api_key=abc123&token=zzz&ok=1",
      '{"authorization":"Basic [REDACTED]","x-api-key":"[REDACTED]"}',
    ]
    for (const sample of paritySamples) {
      expect(redactLogText(sample)).toBe(leafRedactLogText(sample))
    }
    expect(redactLogText("")).toBe("")
    expect(redactLogText('authorization: "Bearer tok-unquoted"')).toBe('authorization: "Bearer ***"')
    expect(redactLogText('x-api-key: "raw-unquoted-key"')).toBe('x-api-key: "***"')
    expect(redactLogText('{"authorization":"   "}')).toBe('{"authorization":"   "}')
  })
})

describe("cn", () => {
  it("merges tailwind class lists, deduplicating conflicts", () => {
    expect(cn("px-2", "px-4")).toBe("px-4")
    expect(cn("text-red-500", false && "text-blue-500", null, undefined)).toBe("text-red-500")
    expect(cn(["a", "b"])).toBe("a b")
  })
})

describe("pad", () => {
  it("zero-pads single digits and keeps double digits", () => {
    expect(pad(1)).toBe("01")
    expect(pad(9)).toBe("09")
    expect(pad(10)).toBe("10")
    expect(pad(0)).toBe("00")
  })
})

describe("toErrorMessage", () => {
  it("extracts the message from Error instances", () => {
    expect(toErrorMessage(new Error("boom"))).toBe("boom")
  })

  it("stringifies non-Error values", () => {
    expect(toErrorMessage("raw string")).toBe("raw string")
    expect(toErrorMessage(42)).toBe("42")
    expect(toErrorMessage(undefined)).toBe("undefined")
  })
})

describe("uniqueNonEmpty", () => {
  it("trims, dedupes, and drops empty values", () => {
    expect(uniqueNonEmpty([" a ", "b", "a", "", "  ", "b"])).toEqual(["a", "b"])
  })

  it("returns an empty array for empty input", () => {
    expect(uniqueNonEmpty([])).toEqual([])
    expect(uniqueNonEmpty(["", " "])).toEqual([])
  })
})

describe("validateSeverity", () => {
  it("passes through valid severities", () => {
    expect(validateSeverity("error")).toBe("error")
    expect(validateSeverity("warning")).toBe("warning")
    expect(validateSeverity("info")).toBe("info")
  })

  it("maps critical-class severities fail-closed to error and falls back to warning for unknown values", () => {
    expect(validateSeverity("critical")).toBe("error")
    expect(validateSeverity("bogus")).toBe("warning")
    expect(validateSeverity(null)).toBe("warning")
    expect(validateSeverity(undefined)).toBe("warning")
  })
})
