import { describe, expect, it } from "vitest"
import {
  DEFAULT_ALLOWED_ORIGINS,
  TokenBucket,
  buildAllowedOrigins,
  corsHeadersFor,
  hmacIp,
  isSameOriginRequest,
  isValidUuid,
  parseBasicAuth,
  timingSafeEqualStr,
} from "../../analytics-worker/src/security"

describe("analytics-worker security helpers", () => {
  it("timingSafeEqualStr compares equal, unequal, prefix, and UTF-8 strings safely", () => {
    expect(timingSafeEqualStr("", "")).toBe(true)
    expect(timingSafeEqualStr("secret-token", "secret-token")).toBe(true)
    expect(timingSafeEqualStr("secret-token", "secret-tokeN")).toBe(false)
    expect(timingSafeEqualStr("short", "shorter")).toBe(false)
    expect(timingSafeEqualStr("longer-val", "long")).toBe(false)
    expect(timingSafeEqualStr("密钥-α", "密钥-α")).toBe(true)
    expect(timingSafeEqualStr("密钥-α", "密钥-β")).toBe(false)
  })

  it("parseBasicAuth parses valid credentials and rejects malformed headers", () => {
    expect(parseBasicAuth(null)).toBeNull()
    expect(parseBasicAuth("Bearer tok")).toBeNull()
    expect(parseBasicAuth("Basic not_valid_base64!!!")).toBeNull()
    // "nocolon" base64
    expect(parseBasicAuth(`Basic ${btoa("nocolon")}`)).toBeNull()

    expect(parseBasicAuth(`Basic ${btoa("admin:s3cr3t:extra")}`)).toEqual({
      user: "admin",
      pass: "s3cr3t:extra",
    })

    const utf8Creds = new TextEncoder().encode("管理员:密码123")
    const binary = Array.from(utf8Creds, (b) => String.fromCharCode(b)).join("")
    expect(parseBasicAuth(`basic ${btoa(binary)}`)).toEqual({
      user: "管理员",
      pass: "密码123",
    })
  })

  it("isValidUuid validates RFC 4122 UUIDs and rejects invalid values", () => {
    expect(isValidUuid("550e8400-e29b-41d4-a716-446655440000")).toBe(true)
    expect(isValidUuid("550E8400-E29B-41D4-A716-446655440000")).toBe(true)
    expect(isValidUuid("12345678-1234-1234-9abc-1234567890ab")).toBe(true)
    expect(isValidUuid("")).toBe(false)
    expect(isValidUuid("not-a-uuid")).toBe(false)
    expect(isValidUuid("550e8400-e29b-61d4-a716-446655440000")).toBe(false)
    expect(isValidUuid(null)).toBe(false)
    expect(isValidUuid(42)).toBe(false)
  })

  it("hmacIp returns hex digest with pepper and fails closed without pepper", async () => {
    expect(await hmacIp("203.0.113.5", "")).toBeNull()
    expect(await hmacIp("203.0.113.5", "   ")).toBeNull()

    const h1 = await hmacIp("203.0.113.5", "pepper-a")
    const h2 = await hmacIp("203.0.113.5", "pepper-a")
    const h3 = await hmacIp("203.0.113.5", "pepper-b")
    const h4 = await hmacIp("203.0.113.6", "pepper-a")

    expect(h1).toMatch(/^[0-9a-f]{64}$/)
    expect(h1).toBe(h2)
    expect(h1).not.toBe(h3)
    expect(h1).not.toBe(h4)
  })

  it("buildAllowedOrigins and corsHeadersFor restrict origins strictly", () => {
    expect(buildAllowedOrigins()).toEqual([...DEFAULT_ALLOWED_ORIGINS])
    expect(buildAllowedOrigins(" https://example.com , , https://admin.local ")).toEqual([
      ...DEFAULT_ALLOWED_ORIGINS,
      "https://example.com",
      "https://admin.local",
    ])

    const defaultAllowed = corsHeadersFor("tauri://localhost")
    expect(defaultAllowed["Access-Control-Allow-Origin"]).toBe("tauri://localhost")
    expect(defaultAllowed.Vary).toBe("Origin")

    const blocked = corsHeadersFor("https://evil.example")
    expect(blocked["Access-Control-Allow-Origin"]).toBeUndefined()
    expect(blocked.Vary).toBe("Origin")

    const missingOrigin = corsHeadersFor(null)
    expect(missingOrigin["Access-Control-Allow-Origin"]).toBeUndefined()
  })

  it("isSameOriginRequest enforces Origin and Sec-Fetch-Site against CSRF", () => {
    const origin = "https://analytics.example"
    expect(isSameOriginRequest(origin, "same-origin", origin)).toBe(true)
    expect(isSameOriginRequest(origin, null, origin)).toBe(false)
    expect(isSameOriginRequest(null, "same-origin", origin)).toBe(false)
    expect(isSameOriginRequest(null, null, origin)).toBe(false)
    expect(isSameOriginRequest(origin, "cross-site", origin)).toBe(false)
    expect(isSameOriginRequest("https://attacker.example", "same-origin", origin)).toBe(false)
  })

  it("TokenBucket limits bursts, refills over time, handles zero capacity, and evicts oldest keys", () => {
    const bucket = new TokenBucket(2, 1, 2)
    expect(bucket.allow("ip-1", 1000)).toBe(true)
    expect(bucket.allow("ip-1", 1000)).toBe(true)
    expect(bucket.allow("ip-1", 1000)).toBe(false)

    // Clock jitter backwards should not grant tokens
    expect(bucket.allow("ip-1", 900)).toBe(false)
    // +1000ms grants 1 token
    expect(bucket.allow("ip-1", 2000)).toBe(true)
    expect(bucket.allow("ip-1", 2000)).toBe(false)

    // Exceed maxKeys = 2 triggers oldest key ("ip-1") eviction
    expect(bucket.allow("ip-2", 2000)).toBe(true)
    expect(bucket.allow("ip-3", 2000)).toBe(true)
    expect(bucket.allow("ip-1", 2000)).toBe(true)

    const zeroCap = new TokenBucket(0, 1)
    expect(zeroCap.allow("ip-z", 1000)).toBe(false)

    const zeroMaxKeys = new TokenBucket(1, 1, 0)
    expect(zeroMaxKeys.allow("ip-0", 1000)).toBe(true)
  })
})
