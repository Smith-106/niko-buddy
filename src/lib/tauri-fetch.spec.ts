import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  assertSafeUrl,
  getGuardedBrowserFetch,
  getHttpFetch,
  getTauriPluginFetch,
  isFetchNetworkError,
  isPrivateOrReservedHostname,
  resetHttpFetchForTests,
  setAllowHttpLoopbackForTests,
} from "./tauri-fetch"

/**
 * SEC-02 / ISS-20260724-006 coverage for the outbound HTTP helper.
 *
 * In the vitest node environment `isNodeRuntime` is true, so the module takes
 * the platform-fetch path; the Tauri-bridge path is exercised by re-importing
 * the module with a stubbed `window` (vi.resetModules) in the dedicated
 * describe block below.
 */

const pluginFetchMock = vi.hoisted(() => vi.fn())

vi.mock("@tauri-apps/plugin-http", () => ({
  fetch: pluginFetchMock,
}))

const nativeFetch = globalThis.fetch

beforeEach(() => {
  resetHttpFetchForTests()
  setAllowHttpLoopbackForTests(false)
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetHttpFetchForTests()
  setAllowHttpLoopbackForTests(false)
  vi.clearAllMocks()
  // Restore the original fetch so later module instances see the real one.
  globalThis.fetch = nativeFetch
})

describe("getHttpFetch (node runtime)", () => {
  it("uses native fetch in a plain browser without Tauri internals (P2-4 absorb)", async () => {
    vi.stubGlobal("window", {})
    vi.resetModules()
    const nativeFetchStub = vi.fn(async () => new Response("ok"))
    vi.stubGlobal("fetch", nativeFetchStub)

    const mod = await import("./tauri-fetch")
    mod.resetHttpFetchForTests()
    const httpFetch = await mod.getHttpFetch()

    await expect(httpFetch("https://example.com")).resolves.toBeInstanceOf(Response)
    // Browser fetch wrapper forces redirect: "manual" so 3xx cannot cross SSRF boundaries.
    expect(nativeFetchStub).toHaveBeenCalledWith("https://example.com", { redirect: "manual" })
  })

  it("wraps platform fetch and passes safe HTTPS requests through with init", async () => {
    const fetchStub = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => new Response("ok"))
    vi.stubGlobal("fetch", fetchStub)

    const httpFetch = await getHttpFetch()
    const res = await httpFetch("https://api.example.com/v1/chat", { method: "POST", body: "{}" })

    expect(res).toBeInstanceOf(Response)
    expect(fetchStub).toHaveBeenCalledWith("https://api.example.com/v1/chat", {
      method: "POST",
      body: "{}",
      redirect: "manual",
    })
  })

  it("accepts URL and Request inputs in addition to plain strings", async () => {
    const fetchStub = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => new Response("ok"))
    vi.stubGlobal("fetch", fetchStub)

    const httpFetch = await getHttpFetch()
    await httpFetch(new URL("https://api.example.com/a"))
    await httpFetch(new Request("https://api.example.com/b", { method: "GET" }))

    expect(fetchStub).toHaveBeenCalledTimes(2)
    expect(fetchStub.mock.calls[0]?.[0]?.toString()).toBe("https://api.example.com/a")
  })

  it("caches the fetch promise so repeated calls do not rebuild the wrapper", async () => {
    const p1 = getHttpFetch()
    const p2 = getHttpFetch()
    expect(p1).toBe(p2)
    await p1

    resetHttpFetchForTests()
    const p3 = getHttpFetch()
    expect(p3).not.toBe(p1)
  })

  it("rejects non-HTTPS protocols (file://, ftp://) and public http://", async () => {
    const fetchStub = vi.fn()
    vi.stubGlobal("fetch", fetchStub)

    const httpFetch = await getHttpFetch()
    expect(() => httpFetch("http://example.com/data")).toThrow(/non-HTTPS/)
    expect(() => httpFetch("file:///etc/passwd")).toThrow(/non-HTTPS/)
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it("rejects private, loopback, link-local and reserved hostnames over HTTPS", async () => {
    const fetchStub = vi.fn()
    vi.stubGlobal("fetch", fetchStub)

    const httpFetch = await getHttpFetch()
    const bad = [
      "https://127.0.0.1/x",
      "https://localhost/x",
      "https://10.1.2.3/x",
      "https://172.16.0.1/x",
      "https://172.31.255.1/x",
      "https://192.168.1.10/x",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/x",
      "https://[::]/x",
      "https://[fc00::1]/x",
      "https://[fd12::1]/x",
      "https://[fe80::1]/x",
      "https://[febf::1]/x",
      "https://[::ffff:127.0.0.1]/x",
      "https://[::ffff:169.254.169.254]/latest/meta-data",
      "https://100.64.0.1/x",
      "https://100.127.255.254/x",
      "https://0.0.0.0/x",
      "https://localhost./x",
      "https://sub.localhost/x",
      "https://intranet.local/x",
      "https://db.internal/x",
    ]
    for (const url of bad) {
      expect(() => httpFetch(url)).toThrow(/private|reserved|SSRF/)
    }
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it("allows CGNAT non-reserved public boundaries (100.63.0.1 and 100.128.0.1) over HTTPS", async () => {
    const fetchStub = vi.fn(async () => new Response("ok"))
    vi.stubGlobal("fetch", fetchStub)

    const httpFetch = await getHttpFetch()
    await expect(httpFetch("https://100.63.0.1/x")).resolves.toBeInstanceOf(Response)
    await expect(httpFetch("https://100.128.0.1/x")).resolves.toBeInstanceOf(Response)
    expect(fetchStub).toHaveBeenCalledTimes(2)
  })

  it("rejects URLs containing embedded credentials even on loopback", async () => {
    const fetchStub = vi.fn()
    vi.stubGlobal("fetch", fetchStub)

    expect(() => assertSafeUrl("https://user:pass@example.com/api")).toThrow(
      /\[SEC-02\] Blocked URL with embedded credentials/,
    )
    expect(() => assertSafeUrl("https://token@example.com/api")).toThrow(
      /\[SEC-02\] Blocked URL with embedded credentials/,
    )

    setAllowHttpLoopbackForTests(true)
    try {
      const httpFetch = await getHttpFetch()
      expect(() => httpFetch("http://user:pass@localhost:11434/api/tags")).toThrow(
        /\[SEC-02\] Blocked URL with embedded credentials/,
      )
      expect(fetchStub).not.toHaveBeenCalled()
    } finally {
      setAllowHttpLoopbackForTests(false)
    }
  })

  it("throws a descriptive error for unparseable URLs", async () => {
    const fetchStub = vi.fn()
    vi.stubGlobal("fetch", fetchStub)

    const httpFetch = await getHttpFetch()
    expect(() => httpFetch("not a url" as unknown as RequestInfo)).toThrow(/\[SEC-02\] Invalid URL/)
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it("allows http:// for loopback and private-network endpoints by default (LL-1)", async () => {
    const fetchStub = vi.fn(async () => new Response("mock"))
    vi.stubGlobal("fetch", fetchStub)

    const httpFetch = await getHttpFetch()
    const allowed = [
      "http://localhost:11434/v1/chat/completions",
      "http://localhost/v1",
      "http://127.0.0.1:11434/v1/embeddings",
      "http://127.0.0.2:8765/v1",
      "http://[::1]:11434/v1/models",
      "http://10.1.2.3:8080/v1",
      "http://172.16.0.1:1234/v1",
      "http://172.31.255.9:11434/v1",
      "http://192.168.1.50:11434/v1",
      "http://ollama.local:11434/v1",
    ]
    for (const url of allowed) {
      await expect(httpFetch(url)).resolves.toBeInstanceOf(Response)
    }
    expect(fetchStub).toHaveBeenCalledTimes(allowed.length)
  })

  it("keeps public http:// blocked, with or without the legacy test toggle (LL-1)", async () => {
    const fetchStub = vi.fn()
    vi.stubGlobal("fetch", fetchStub)

    const httpFetch = await getHttpFetch()
    const blocked = [
      "http://example.com/data",
      "http://api.openai.com/v1/chat/completions",
      "http://8.8.8.8/x",
      "http://11.0.0.1/x",
      "http://126.0.0.1/x",
      "http://172.15.0.1/x",
      "http://172.32.0.1/x",
      "http://192.169.1.1/x",
      "http://169.254.169.254/latest/meta-data",
      "http://localhost.evil.com/x",
      "http://127.0.0.1.evil.com/x",
      "http://db.internal/x",
    ]
    for (const url of blocked) {
      expect(() => httpFetch(url)).toThrow(/non-HTTPS/)
    }

    // The legacy bypass toggle must not open public http.
    setAllowHttpLoopbackForTests(true)
    expect(() => httpFetch("http://example.com/data")).toThrow(/non-HTTPS/)
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it("leaves https: behavior unchanged (public pass, private/reserved still rejected)", async () => {
    const fetchStub = vi.fn(async () => new Response("ok"))
    vi.stubGlobal("fetch", fetchStub)

    const httpFetch = await getHttpFetch()
    await expect(httpFetch("https://api.openai.com/v1/chat/completions")).resolves.toBeInstanceOf(Response)
    expect(() => httpFetch("https://192.168.1.50:11434/v1")).toThrow(/private|reserved|SSRF/)
    expect(() => httpFetch("https://localhost:11434/v1")).toThrow(/private|reserved|SSRF/)
    expect(fetchStub).toHaveBeenCalledTimes(1)
  })
})

describe("getHttpFetch (Tauri bridge present)", () => {
  it("routes through the Tauri HTTP plugin when __TAURI_INTERNALS__ exists", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} })
    vi.resetModules()
    pluginFetchMock.mockResolvedValue(new Response("plugin"))

    const mod = await import("./tauri-fetch")
    mod.resetHttpFetchForTests()
    const httpFetch = await mod.getHttpFetch()
    const res = await httpFetch("https://api.example.com/x")

    expect(res).toBeInstanceOf(Response)
    expect(pluginFetchMock).toHaveBeenCalledWith("https://api.example.com/x", {
      maxRedirections: 0,
    })
  })

  it("falls back to the platform fetch when the plugin import fails", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} })
    vi.resetModules()
    vi.doMock("@tauri-apps/plugin-http", () => {
      throw new Error("plugin module load failed")
    })
    const fetchStub = vi.fn(async () => new Response("native"))
    vi.stubGlobal("fetch", fetchStub)

    try {
      const mod = await import("./tauri-fetch")
      mod.resetHttpFetchForTests()
      const httpFetch = await mod.getHttpFetch()
      const res = await httpFetch("https://api.example.com/x")

      expect(res).toBeInstanceOf(Response)
      expect(fetchStub).toHaveBeenCalledWith("https://api.example.com/x", { redirect: "manual" })
    } finally {
      vi.doMock("@tauri-apps/plugin-http", () => ({
        fetch: pluginFetchMock,
      }))
    }
  })
})

describe("isPrivateOrReservedHostname IPv4/IPv6 Rust 对齐校验", () => {
  it("拦截 15 类 IPv4 保留段与八进制/十六进制/单整数绕过编码", () => {
    const blockedV4 = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.1",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.254",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "0177.0.0.1",
      "2130706433",
      "0x7f.0.0.1",
      "127.1",
    ]
    for (const host of blockedV4) {
      expect(isPrivateOrReservedHostname(host), `expected blocked: ${host}`).toBe(true)
    }
    for (const publicHost of ["1.1.1.1", "8.8.8.8", "100.63.255.1", "172.32.0.1", "198.17.255.1"]) {
      expect(isPrivateOrReservedHostname(publicHost), `expected public: ${publicHost}`).toBe(false)
    }
  })

  it("拦截全部 IPv6 保留/转换前缀并放行合法公网 IPv6 与本地大模型 LL-1", async () => {
    const blockedV6 = [
      "[::]",
      "[::1]",
      "[::7f00:1]",
      "[::ffff:127.0.0.1]",
      "[::ffff:0:127.0.0.1]",
      "[::ffff:0:7f00:1]",
      "[64:ff9b::127.0.0.1]",
      "[64:ff9b:1::1]",
      "[2002:7f00:1::]",
      "[2001:0000::1]",
      "[100::1]",
      "[fc00::1]",
      "[fd12:3456::1]",
      "[fe80::1%eth0]",
      "[fec0::1]",
      "[2001:db8::1]",
      "[ff02::1]",
      "[malformed:ipv6]",
      "[2606:4700:127.0.0.1::1]",
      "[2606:4700::127.1]",
      "gateway.localdomain",
    ]
    for (const host of blockedV6) {
      expect(isPrivateOrReservedHostname(host), `expected blocked IPv6/host: ${host}`).toBe(true)
    }
    expect(isPrivateOrReservedHostname("[2606:4700:4700::1111]")).toBe(false)
    expect(isPrivateOrReservedHostname("[2001:4860:4860::8888]")).toBe(false)

    // LL-1 本地 plain http 豁免保持可用
    const fetchStub = vi.fn(async () => new Response("ok"))
    vi.stubGlobal("fetch", fetchStub)
    resetHttpFetchForTests()
    const httpFetch = await getHttpFetch()
    await expect(httpFetch("http://127.0.0.1:11434/api/tags")).resolves.toBeInstanceOf(Response)
  })
})

describe("isFetchNetworkError", () => {
  it("returns false for non-Error values and AbortErrors", () => {
    expect(isFetchNetworkError("some string")).toBe(false)
    expect(isFetchNetworkError(null)).toBe(false)
    expect(isFetchNetworkError(new DOMException("aborted", "AbortError"))).toBe(false)
    const abortError = new Error("aborted")
    abortError.name = "AbortError"
    expect(isFetchNetworkError(abortError)).toBe(false)
  })

  it("detects Chromium TypeError / failed-to-fetch failures", () => {
    expect(isFetchNetworkError(new TypeError("Failed to fetch"))).toBe(true)
    expect(isFetchNetworkError(new Error("Failed to fetch"))).toBe(true)
  })

  it("detects WebKit 'Load failed' and Tauri/Rust send-stage failures", () => {
    expect(isFetchNetworkError(new Error("Load failed"))).toBe(true)
    expect(isFetchNetworkError(new Error("error sending request for url (http://localhost:11434/v1)"))).toBe(true)
    expect(isFetchNetworkError(new Error("a network error occurred while talking to the upstream"))).toBe(true)
  })

  it("returns false for unrelated errors and programmer TypeErrors (DEF-051)", () => {
    expect(isFetchNetworkError(new Error("HTTP 500 Internal Server Error"))).toBe(false)
    expect(isFetchNetworkError(new Error("Request failed with status code 429"))).toBe(false)
    expect(isFetchNetworkError(new TypeError("Cannot read properties of undefined (reading 'headers')"))).toBe(false)
    expect(isFetchNetworkError(new TypeError("Invalid URL"))).toBe(false)
    expect(isFetchNetworkError(new TypeError("NetworkError when attempting to fetch resource."))).toBe(true)
  })
})

describe("manual 3xx redirect SSRF guard", () => {
  it("blocks redirects to cloud metadata, public-to-RFC1918, file://, invalid Location, and >5 hops", async () => {
    const scenarios = [
      {
        location: "http://169.254.169.254/latest/meta-data",
        pattern: /non-HTTPS|private|SSRF/i,
      },
      {
        location: "https://169.254.169.254/latest/meta-data",
        pattern: /private|reserved|SSRF/i,
      },
      {
        location: "http://10.0.0.1/internal",
        pattern: /local\/private|SSRF/i,
      },
      {
        location: "https://192.168.1.1/admin",
        pattern: /private|reserved|SSRF/i,
      },
      {
        location: "file:///etc/passwd",
        pattern: /non-HTTPS/i,
      },
      {
        location: "http://[",
        pattern: /Invalid redirect Location/i,
      },
    ]

    for (const { location, pattern } of scenarios) {
      const fetchStub = vi.fn(async () => {
        const res = new Response(null, { status: 302 })
        res.headers.set("location", location)
        return res
      })
      vi.stubGlobal("fetch", fetchStub)
      resetHttpFetchForTests()
      const httpFetch = await getHttpFetch()
      await expect(httpFetch("https://api.example.com/start")).rejects.toThrow(pattern)
      expect(fetchStub).toHaveBeenCalledTimes(1)
    }

    // Exceeding max 5 redirect hops throws
    const loopStub = vi.fn(async (_input: RequestInfo | URL) => {
      const res = new Response(null, { status: 302 })
      res.headers.set("location", "https://api.example.com/hop")
      return res
    })
    vi.stubGlobal("fetch", loopStub)
    resetHttpFetchForTests()
    const httpFetch = await getHttpFetch()
    await expect(httpFetch("https://api.example.com/hop0")).rejects.toThrow(/Too many redirects/)
    expect(loopStub).toHaveBeenCalledTimes(6)
  })

  it("handles public HTTPS redirects, 303->GET drop-body, 307/308 preserve POST+body, Request input, and missing Location", async () => {
    // 1. 303 downgrades POST to GET and strips body & content-type/content-length
    const fetch303 = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 303,
          headers: { location: "/v2/models" },
        }),
      )
      .mockResolvedValueOnce(new Response("ok", { status: 200 }))
    vi.stubGlobal("fetch", fetch303)
    resetHttpFetchForTests()
    const httpFetch303 = await getHttpFetch()
    const r303 = await httpFetch303("https://api.example.com/v1/models", {
      method: "POST",
      headers: { "content-type": "application/json", "x-trace": "1" },
      body: '{"x":1}',
    })
    expect(await r303.text()).toBe("ok")
    expect(fetch303).toHaveBeenCalledTimes(2)
    expect(fetch303.mock.calls[1]?.[0]).toBe("https://api.example.com/v2/models")
    const init303 = fetch303.mock.calls[1]?.[1]
    expect(init303?.method).toBe("GET")
    expect(init303?.body).toBeUndefined()
    expect(new Headers(init303?.headers).has("content-type")).toBe(false)
    expect(new Headers(init303?.headers).get("x-trace")).toBe("1")

    // 2. 307 preserves method & body + 303 without headers branch
    const fetch307 = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { location: "https://cdn.example.com/v2/chat" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example.com/v2/final" },
        }),
      )
      .mockResolvedValueOnce(new Response("final", { status: 200 }))
    vi.stubGlobal("fetch", fetch307)
    resetHttpFetchForTests()
    const httpFetch307 = await getHttpFetch()
    const callerInit = { method: "POST", body: '{"prompt":"hi"}' }
    const r307 = await httpFetch307("https://api.example.com/chat", callerInit)
    expect(await r307.text()).toBe("final")
    expect(fetch307).toHaveBeenCalledTimes(3)
    expect(fetch307.mock.calls[1]?.[1]).toEqual({
      method: "POST",
      body: '{"prompt":"hi"}',
      redirect: "manual",
    })
    expect(fetch307.mock.calls[2]?.[1]).toEqual({ method: "GET", redirect: "manual" })

    // 3. Request input over 308 preserves Request method, and 302 GET without init stays undefined
    const fetchReq = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
          headers: { location: "https://api.example.com/b" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: "https://api.example.com/c" },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 302 }))
    vi.stubGlobal("fetch", fetchReq)
    resetHttpFetchForTests()
    const httpFetchReq = await getHttpFetch()
    const resReq = await httpFetchReq(new Request("https://api.example.com/a", { method: "DELETE" }))
    expect(resReq.status).toBe(302)
    expect(fetchReq.mock.calls[1]?.[1]).toEqual({ method: "DELETE", redirect: "manual" })

    // 4. Plain GET 302 with manual redirect override
    const fetchPlainGet = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/next" } }))
      .mockResolvedValueOnce(new Response(null, { status: 303, headers: { location: "/final" } }))
      .mockResolvedValueOnce({ status: 302 } as Response)
    vi.stubGlobal("fetch", fetchPlainGet)
    resetHttpFetchForTests()
    const httpPlainGet = await getHttpFetch()
    const plainRes = await httpPlainGet(new URL("https://api.example.com/start"))
    expect(plainRes.status).toBe(302)
    expect(fetchPlainGet.mock.calls[1]?.[1]).toEqual({ redirect: "manual" })
    expect(fetchPlainGet.mock.calls[2]?.[1]).toEqual({ method: "GET", redirect: "manual" })

    // 5. Tauri plugin path passes maxRedirections: 0 on every hop without mutating callerInit
    vi.unstubAllGlobals()
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} })
    vi.doMock("@tauri-apps/plugin-http", () => ({
      fetch: pluginFetchMock,
    }))
    vi.resetModules()
    pluginFetchMock.mockReset()
    pluginFetchMock
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "/v2" } }))
      .mockResolvedValueOnce(new Response("tauri-ok", { status: 200 }))
    const mod = await import("./tauri-fetch")
    mod.resetHttpFetchForTests()
    const tauriFetch = await mod.getHttpFetch()
    const tauriCallerInit: RequestInit = { method: "POST", body: '{"k":1}' }
    const tauriRes = await tauriFetch("https://api.example.com/v1", tauriCallerInit)
    expect(await tauriRes.text()).toBe("tauri-ok")
    expect(tauriCallerInit).toEqual({ method: "POST", body: '{"k":1}' })
    expect(pluginFetchMock).toHaveBeenNthCalledWith(1, "https://api.example.com/v1", {
      method: "POST",
      body: '{"k":1}',
      maxRedirections: 0,
    })
    expect(pluginFetchMock).toHaveBeenNthCalledWith(2, "https://api.example.com/v2", {
      method: "GET",
      maxRedirections: 0,
    })
  })

  it("W11 A-05: 浏览器 fetch 强制覆盖 redirect:'manual' 并 fail-closed 拦截 opaqueredirect", async () => {
    const fetchOpaque = vi.fn(async () => ({ type: "opaqueredirect", status: 0 }) as Response)
    vi.stubGlobal("fetch", fetchOpaque)
    resetHttpFetchForTests()

    const guarded = getGuardedBrowserFetch()
    expect(guarded).toBeDefined()
    await expect(guarded!("https://api.example.com/start", { redirect: "follow" })).rejects.toThrow(
      /\[SEC-02\] Blocked opaque redirect/,
    )
    expect(fetchOpaque).toHaveBeenCalledWith("https://api.example.com/start", { redirect: "manual" })

    vi.stubGlobal("fetch", undefined)
    expect(getGuardedBrowserFetch()).toBeUndefined()
  })

  it("W13 A-20: getTauriPluginFetch loads plugin-http with URL/redirect guard and leaves getHttpFetch cache untouched", async () => {
    vi.stubGlobal("window", {})
    pluginFetchMock.mockReset()
    pluginFetchMock.mockResolvedValueOnce(new Response("plugin-direct", { status: 200 }))
    const browserSpy = vi.fn(async () => new Response("browser", { status: 200 }))
    vi.stubGlobal("fetch", browserSpy)
    resetHttpFetchForTests()

    const directFetch = await getTauriPluginFetch()
    const res = await directFetch("https://api.example.com/telemetry", { method: "POST" })
    expect(await res.text()).toBe("plugin-direct")
    expect(pluginFetchMock).toHaveBeenCalledWith("https://api.example.com/telemetry", {
      method: "POST",
      maxRedirections: 0,
    })

    expect(() => directFetch("http://169.254.169.254/latest/meta-data")).toThrow(/\[SEC-02\]/)
    expect(() => directFetch("https://127.0.0.1/admin")).toThrow(/\[SEC-02\]/)

    const httpFetch = await getHttpFetch()
    const browserRes = await httpFetch("https://api.example.com/browser")
    expect(await browserRes.text()).toBe("browser")
    expect(browserSpy).toHaveBeenCalledTimes(1)
  })

  it("ADR-005 DEC-R4: 跨源 3xx 重定向自动剥离 Authorization / Proxy-Authorization / Cookie，同源保留", async () => {
    // 1. 跨源 307 重定向（init.headers）：必须剥离敏感凭据头并保留普通头，且不污染调用方 init
    const fetchCross = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { location: "https://cdn.other-origin.example/v2/chat" },
        }),
      )
      .mockResolvedValueOnce(new Response("cross-ok", { status: 200 }))
    vi.stubGlobal("fetch", fetchCross)
    resetHttpFetchForTests()

    const httpFetch = await getHttpFetch()
    const origHeaders = new Headers({
      Authorization: "Bearer secret-token",
      "Proxy-Authorization": "Basic cHJveHk6c2VjcmV0",
      Cookie: "session=abc123",
      "X-Trace": "trace-keep",
    })
    const resCross = await httpFetch("https://api.example.com/v1/chat", {
      method: "POST",
      body: '{"ok":true}',
      headers: origHeaders,
    })
    expect(await resCross.text()).toBe("cross-ok")
    expect(fetchCross).toHaveBeenCalledTimes(2)
    const hop2Headers = new Headers(fetchCross.mock.calls[1]?.[1]?.headers)
    expect(hop2Headers.has("authorization")).toBe(false)
    expect(hop2Headers.has("proxy-authorization")).toBe(false)
    expect(hop2Headers.has("cookie")).toBe(false)
    expect(hop2Headers.get("x-trace")).toBe("trace-keep")
    // 调用方传入的 Headers 对象不可被原地篡改
    expect(origHeaders.get("authorization")).toBe("Bearer secret-token")

    // 2. 跨源 302 重定向（Request 对象携带敏感头，init 省略）
    const fetchCrossReq = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://cdn.other-origin.example/file" },
        }),
      )
      .mockResolvedValueOnce(new Response("req-ok", { status: 200 }))
    vi.stubGlobal("fetch", fetchCrossReq)
    resetHttpFetchForTests()

    const httpFetchReq = await getHttpFetch()
    const req = new Request("https://api.example.com/download", {
      method: "GET",
      headers: {
        Authorization: "Bearer req-secret",
        Cookie: "sid=xyz",
        "X-Request-Id": "req-1",
      },
    })
    const resReq = await httpFetchReq(req)
    expect(await resReq.text()).toBe("req-ok")
    const reqHop2Headers = new Headers(fetchCrossReq.mock.calls[1]?.[1]?.headers)
    expect(reqHop2Headers.has("authorization")).toBe(false)
    expect(reqHop2Headers.has("cookie")).toBe(false)
    expect(reqHop2Headers.get("x-request-id")).toBe("req-1")

    // 3. 同源 307 重定向保留 Authorization 与 Cookie
    const fetchSame = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { location: "https://api.example.com/v2/chat" },
        }),
      )
      .mockResolvedValueOnce(new Response("same-ok", { status: 200 }))
    vi.stubGlobal("fetch", fetchSame)
    resetHttpFetchForTests()

    const httpFetchSame = await getHttpFetch()
    const resSame = await httpFetchSame("https://api.example.com/v1/chat", {
      method: "POST",
      headers: {
        Authorization: "Bearer keep-same-origin",
        Cookie: "sid=keep",
      },
    })
    expect(await resSame.text()).toBe("same-ok")
    const sameHop2Headers = new Headers(fetchSame.mock.calls[1]?.[1]?.headers)
    expect(sameHop2Headers.get("authorization")).toBe("Bearer keep-same-origin")
    expect(sameHop2Headers.get("cookie")).toBe("sid=keep")
  })
})
