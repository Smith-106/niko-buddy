import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  assertSafeUrl,
  createRustSafeHttpFetch,
  getGuardedBrowserFetch,
  getHttpFetch,
  getTauriPluginFetch,
  isFetchNetworkError,
  isPrivateOrReservedHostname,
  resetHttpFetchForTests,
  setAllowHttpLoopbackForTests,
  setRustAirGapMode,
  withUrlGuard,
} from "./tauri-fetch"

/**
 * SEC-02 / ISS-20260724-006 coverage for the outbound HTTP helper.
 *
 * In the vitest node environment `isNodeRuntime` is true, so the module takes
 * the platform-fetch path; the Tauri-bridge path is exercised by re-importing
 * the module with a stubbed `window` (vi.resetModules) in the dedicated
 * describe block below.
 */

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
  it("routes through DNS-pinned Rust safe_http_request when __TAURI_INTERNALS__.invoke exists", async () => {
    const invokeStub = vi.fn(async (_cmd: string, args: { onEvent?: { onmessage?: (ev: unknown) => void } }) => {
      args.onEvent?.onmessage?.({
        event: "headers",
        status: 200,
        statusText: "OK",
        finalUrl: "https://api.example.com/x",
        headers: [["content-type", "text/plain"]],
      })
      args.onEvent?.onmessage?.({ event: "chunk", dataBase64: btoa("rust-safe") })
      args.onEvent?.onmessage?.({ event: "end" })
    })
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {
        invoke: invokeStub,
        transformCallback: (cb: unknown) => cb,
      },
    })
    vi.resetModules()

    const mod = await import("./tauri-fetch")
    mod.resetHttpFetchForTests()
    const httpFetch = await mod.getHttpFetch()
    const res = await httpFetch("https://api.example.com/x")

    expect(res).toBeInstanceOf(Response)
    expect(await res.text()).toBe("rust-safe")
    expect(invokeStub).toHaveBeenCalledTimes(1)
    expect(invokeStub.mock.calls[0]?.[0]).toBe("safe_http_fetch")
    expect(invokeStub.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        req: expect.objectContaining({ url: "https://api.example.com/x" }),
      }),
    )
  })

  it("falls back to guarded browser fetch when __TAURI_INTERNALS__ lacks invoke", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} })
    vi.resetModules()
    const fetchStub = vi.fn(async () => new Response("native"))
    vi.stubGlobal("fetch", fetchStub)

    const mod = await import("./tauri-fetch")
    mod.resetHttpFetchForTests()
    const httpFetch = await mod.getHttpFetch()
    const res = await httpFetch("https://api.example.com/x")

    expect(res).toBeInstanceOf(Response)
    expect(fetchStub).toHaveBeenCalledWith("https://api.example.com/x", { redirect: "manual" })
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

    // 5. Fallback guarded fetch when __TAURI_INTERNALS__ lacks invoke enforces redirect: "manual" without mutating callerInit
    vi.unstubAllGlobals()
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} })
    const fallbackFetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "/v2" } }))
      .mockResolvedValueOnce(new Response("tauri-ok", { status: 200 }))
    vi.stubGlobal("fetch", fallbackFetchMock)
    vi.resetModules()
    const mod = await import("./tauri-fetch")
    mod.resetHttpFetchForTests()
    const tauriFetch = await mod.getHttpFetch()
    const tauriCallerInit: RequestInit = { method: "POST", body: '{"k":1}' }
    const tauriRes = await tauriFetch("https://api.example.com/v1", tauriCallerInit)
    expect(await tauriRes.text()).toBe("tauri-ok")
    expect(tauriCallerInit).toEqual({ method: "POST", body: '{"k":1}' })
    expect(fallbackFetchMock).toHaveBeenNthCalledWith(1, "https://api.example.com/v1", {
      method: "POST",
      body: '{"k":1}',
      redirect: "manual",
    })
    expect(fallbackFetchMock).toHaveBeenNthCalledWith(2, "https://api.example.com/v2", {
      method: "GET",
      redirect: "manual",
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

  it("W13 A-20: getTauriPluginFetch routes via guarded fetch / safe_http_request and leaves getHttpFetch cache untouched", async () => {
    vi.stubGlobal("window", {})
    const browserSpy = vi.fn(async () => new Response("browser-guarded", { status: 200 }))
    vi.stubGlobal("fetch", browserSpy)
    resetHttpFetchForTests()

    const directFetch = await getTauriPluginFetch()
    const res = await directFetch("https://api.example.com/telemetry", { method: "POST" })
    expect(await res.text()).toBe("browser-guarded")
    expect(browserSpy).toHaveBeenCalledWith("https://api.example.com/telemetry", {
      method: "POST",
      redirect: "manual",
    })

    expect(() => directFetch("http://169.254.169.254/latest/meta-data")).toThrow(/\[SEC-02\]/)
    expect(() => directFetch("https://127.0.0.1/admin")).toThrow(/\[SEC-02\]/)

    const httpFetch = await getHttpFetch()
    const browserRes = await httpFetch("https://api.example.com/browser")
    expect(await browserRes.text()).toBe("browser-guarded")
    expect(browserSpy).toHaveBeenCalledTimes(2)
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

  it("P1-3: createRustSafeHttpFetch routes desktop requests through DNS-pinned Rust safe_http_fetch with streaming & abort", async () => {
    vi.resetModules()
    vi.doMock("@tauri-apps/api/core", () => ({
      Channel: class MockChannel<T> {
        onmessage: ((msg: T) => void) | null = null
      },
      invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "safe_http_cancel") return true
        if (cmd === "safe_http_fetch") {
          const ch = args?.onEvent as { onmessage?: (msg: unknown) => void }
          ch.onmessage?.({
            event: "headers",
            status: 200,
            statusText: "OK",
            finalUrl: "https://api.example.com/stream",
            headers: [["content-type", "text/event-stream"]],
          })
          ch.onmessage?.({
            event: "chunk",
            dataBase64: btoa("data: hello\n\n"),
          })
          ch.onmessage?.({ event: "end" })
          return undefined
        }
        throw new Error(`unexpected cmd: ${cmd}`)
      }),
    }))

    const rustFetch = createRustSafeHttpFetch()
    const res = await rustFetch("https://api.example.com/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"ping":1}',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    expect(await res.text()).toBe("data: hello\n\n")

    const aborted = new AbortController()
    aborted.abort()
    await expect(
      rustFetch("https://api.example.com/stream", { signal: aborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" })
  })

  it("P1-3b: createRustSafeHttpFetch covers body types, 204, stream cancel, mid-flight abort, error events, and getTauriPluginFetch fallbacks", async () => {
    const invokeMock = vi.fn()
    vi.resetModules()
    vi.doMock("@tauri-apps/api/core", () => ({
      Channel: class MockChannel<T> {
        onmessage: ((msg: T) => void) | null = null
      },
      invoke: invokeMock,
    }))
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const freshFetchMod = await import("./tauri-fetch")
      const rustFetch = freshFetchMod.createRustSafeHttpFetch()

      // 1) All body encodings + invalid header warning + 204 null body + URL/Request input
      invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "safe_http_fetch") {
          const ch = args?.onEvent as { onmessage?: (msg: unknown) => void }
          ch.onmessage?.({
            event: "headers",
            status: 204,
            statusText: "No Content",
            finalUrl: "https://api.example.com/ok",
            headers: [["bad header name", "x"], ["x-ok", "1"]],
          })
          // Duplicate headers event is ignored
          ch.onmessage?.({
            event: "headers",
            status: 200,
            statusText: "OK",
            finalUrl: "https://api.example.com/ok",
            headers: [],
          })
          return undefined
        }
        return true
      })

      const bodies: Array<RequestInit["body"]> = [
        new Uint8Array([65, 66]),
        new Uint8Array(0),
        new Uint8Array([67, 68]).buffer,
        new DataView(new Uint8Array([69, 70]).buffer),
        new URLSearchParams({ a: "1" }),
        new Blob(["blob-body"]),
        123 as unknown as BodyInit,
      ]
      for (const body of bodies) {
        const r = await rustFetch(new URL("https://api.example.com/ok"), { method: "POST", body })
        expect(r.status).toBe(204)
      }
      const reqWithBody = new Request("https://api.example.com/ok", {
        method: "POST",
        headers: { "x-req": "1" },
        body: "from-request",
      })
      const rReq = await rustFetch(reqWithBody)
      expect(rReq.status).toBe(204)

      // 2) Live streaming chunk + empty base64 + end after reader attached, plus cancel path
      let activeChannel: { onmessage?: (msg: unknown) => void } | null = null
      invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "safe_http_cancel") throw new Error("cancel failed")
        if (cmd === "safe_http_fetch") {
          activeChannel = args?.onEvent as { onmessage?: (msg: unknown) => void }
          activeChannel.onmessage?.({
            event: "headers",
            status: 200,
            statusText: "OK",
            finalUrl: "https://api.example.com/live",
            headers: [],
          })
          return undefined
        }
        return true
      })
      const liveRes = await rustFetch("https://api.example.com/live")
      const reader = liveRes.body!.getReader()
      activeChannel!.onmessage?.({ event: "chunk", dataBase64: "" })
      activeChannel!.onmessage?.({ event: "chunk", dataBase64: btoa("hi") })
      activeChannel!.onmessage?.({ event: "end" })
      activeChannel!.onmessage?.({ event: "chunk", dataBase64: btoa("ignored") })
      activeChannel!.onmessage?.({ event: "end" })
      const c1 = await reader.read()
      const c2 = await reader.read()
      const c3 = await reader.read()
      expect(c1.value?.length).toBe(0)
      expect(new TextDecoder().decode(c2.value)).toBe("hi")
      expect(c3.done).toBe(true)

      // 3) Reader cancel triggers safe_http_cancel (and logs warn on rejection)
      const cancelRes = await rustFetch("https://api.example.com/live")
      await cancelRes.body!.cancel("stop")

      // 4) Error event BEFORE stream read (pendingError)
      invokeMock.mockImplementationOnce(async (_cmd: string, args?: Record<string, unknown>) => {
        const ch = args?.onEvent as { onmessage?: (msg: unknown) => void }
        ch.onmessage?.({ event: "headers", status: 200, statusText: "OK", finalUrl: "https://api.example.com/err", headers: [] })
        ch.onmessage?.({ event: "error", message: "mid-stream-fail" })
        return undefined
      })
      const errRes = await rustFetch("https://api.example.com/err")
      await expect(errRes.text()).rejects.toThrow("mid-stream-fail")

      // 5) Error event BEFORE headers (rejects promise)
      invokeMock.mockImplementationOnce(async (_cmd: string, args?: Record<string, unknown>) => {
        const ch = args?.onEvent as { onmessage?: (msg: unknown) => void }
        ch.onmessage?.({ event: "error", message: "" })
        return undefined
      })
      await expect(rustFetch("https://api.example.com/err")).rejects.toThrow("network error")

      // 6) Mid-flight AbortSignal before headers and after headers
      const acBefore = new AbortController()
      let markSlowStarted!: () => void
      const slowStarted = new Promise<void>((r) => { markSlowStarted = r })
      invokeMock.mockImplementationOnce(() => {
        markSlowStarted()
        return new Promise(() => {})
      })
      const pBefore = rustFetch("https://api.example.com/slow", { signal: acBefore.signal })
      await slowStarted
      acBefore.abort()
      await expect(pBefore).rejects.toMatchObject({ name: "AbortError" })

      const acAfter = new AbortController()
      invokeMock.mockImplementationOnce(async (_cmd: string, args?: Record<string, unknown>) => {
        const ch = args?.onEvent as { onmessage?: (msg: unknown) => void }
        ch.onmessage?.({ event: "headers", status: 200, statusText: "OK", finalUrl: "https://api.example.com/slow", headers: [] })
        return undefined
      })
      const slowRes = await rustFetch("https://api.example.com/slow", { signal: acAfter.signal })
      const slowReader = slowRes.body!.getReader()
      invokeMock.mockRejectedValueOnce(new Error("cancel abort fail"))
      acAfter.abort()
      await expect(slowReader.read()).rejects.toMatchObject({ name: "AbortError" })

      // 7) invoke("safe_http_fetch") rejects with AbortError, Error, and non-Error string
      invokeMock.mockRejectedValueOnce(new Error("AbortError: cancelled"))
      await expect(rustFetch("https://api.example.com/rej")).rejects.toMatchObject({ name: "AbortError" })
      invokeMock.mockRejectedValueOnce(new Error("dns failure"))
      await expect(rustFetch("https://api.example.com/rej")).rejects.toThrow("dns failure")
      invokeMock.mockRejectedValueOnce("raw-ipc-err")
      await expect(rustFetch("https://api.example.com/rej")).rejects.toThrow("raw-ipc-err")

      // 8) getTauriPluginFetch with Rust bridge, browser fallback, and unavailable error
      vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke: invokeMock } })
      try {
        const rustClient = await freshFetchMod.getTauriPluginFetch()
        expect(typeof rustClient).toBe("function")
      } finally {
        vi.unstubAllGlobals()
      }
      const savedFetch = globalThis.fetch
      ;(globalThis as unknown as { fetch: unknown }).fetch = undefined
      try {
        await expect(freshFetchMod.getTauriPluginFetch()).rejects.toThrow("safe_http_fetch IPC bridge is unavailable")
      } finally {
        globalThis.fetch = savedFetch
      }

      // 9) Pre-headers chunk + end queueing drained inside ReadableStream.start, plus pre-headers error & double-fail guard
      invokeMock.mockImplementationOnce(async (_cmd: string, args?: Record<string, unknown>) => {
        const ch = args?.onEvent as { onmessage?: (msg: unknown) => void }
        ch.onmessage?.({ event: "chunk", dataBase64: btoa("early-") })
        ch.onmessage?.({ event: "chunk", dataBase64: btoa("body") })
        ch.onmessage?.({ event: "end" })
        ch.onmessage?.({ event: "headers", status: 200, statusText: "OK", finalUrl: "https://api.example.com/early", headers: [] })
        return undefined
      })
      const earlyRes = await rustFetch("https://api.example.com/early")
      expect(await earlyRes.text()).toBe("early-body")

      // Pre-headers chunk then error AFTER headers while streamController is already closed (double failRequest)
      invokeMock.mockImplementationOnce(async (_cmd: string, args?: Record<string, unknown>) => {
        const ch = args?.onEvent as { onmessage?: (msg: unknown) => void }
        ch.onmessage?.({ event: "headers", status: 200, statusText: "OK", finalUrl: "https://api.example.com/double-err", headers: [] })
        ch.onmessage?.({ event: "end" })
        ch.onmessage?.({ event: "error", message: "late-ignored" })
        return undefined
      })
      const lateErrRes = await rustFetch("https://api.example.com/double-err")
      expect(await lateErrRes.text()).toBe("")

      // 10) parseIpv4Octets / parseIpv6Segments / isPrivateOrReservedHostname edge cases
      expect(freshFetchMod.isPrivateOrReservedHostname("   ")).toBe(true)
      expect(freshFetchMod.isPrivateOrReservedHostname("127.0.1")).toBe(true)
      expect(freshFetchMod.isPrivateOrReservedHostname("127.0.65536")).toBe(false)
      expect(freshFetchMod.isPrivateOrReservedHostname("127.16777216")).toBe(false)
      expect(freshFetchMod.isPrivateOrReservedHostname("4294967296")).toBe(false)
      expect(freshFetchMod.isPrivateOrReservedHostname("256.0.0.1")).toBe(false)
      expect(freshFetchMod.isPrivateOrReservedHostname("127.0.0.256")).toBe(false)
      expect(freshFetchMod.isPrivateOrReservedHostname("1.2.3.4.5")).toBe(false)
      expect(freshFetchMod.isPrivateOrReservedHostname("127..0.1")).toBe(false)
      expect(freshFetchMod.isPrivateOrReservedHostname("[::1::2]")).toBe(true)
      expect(freshFetchMod.isPrivateOrReservedHostname("[1:2:3:4:5:6:7:8::]")).toBe(true)
      expect(freshFetchMod.isPrivateOrReservedHostname("[::ffff:256.0.0.1]")).toBe(true)
      expect(freshFetchMod.isPrivateOrReservedHostname("[1:2:3::4:5:]")).toBe(true)
      expect(freshFetchMod.isPrivateOrReservedHostname("[2606:4700:4700:0:0:0:0:1111]")).toBe(false)
    } finally {
      warnSpy.mockRestore()
      vi.doUnmock("@tauri-apps/api/core")
      vi.resetModules()
    }
  })

  it("Wave 2A: forwards vaultAuth to Rust safe_http_fetch and strips it cleanly in withUrlGuard", async () => {
    // 1) Non-Tauri withUrlGuard strips vaultAuth without mutating caller init
    const nativeStub = vi.fn<typeof globalThis.fetch>(async () => new Response("ok", { status: 200 }))
    const guarded = withUrlGuard(nativeStub)
    const callerInit = {
      method: "POST",
      body: '{"hello":1}',
      vaultAuth: {
        vaultKey: "llm-key:providerConfigs:openai.apiKey",
        headerName: "authorization",
        valuePrefix: "Bearer ",
      },
    }
    const resBrowser = await guarded("https://api.example.com/v1/chat", callerInit)
    expect(await resBrowser.text()).toBe("ok")
    expect(nativeStub).toHaveBeenCalledTimes(1)
    const forwardedInit = nativeStub.mock.calls[0]?.[1] as Record<string, unknown> | undefined
    expect(forwardedInit).toEqual({
      method: "POST",
      body: '{"hello":1}',
      redirect: "manual",
    })
    expect("vaultAuth" in (forwardedInit ?? {})).toBe(false)
    expect(callerInit.vaultAuth.vaultKey).toBe("llm-key:providerConfigs:openai.apiKey")

    // 2) Tauri createRustSafeHttpFetch forwards vaultAuth inside req payload
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "safe_http_fetch") {
        const ch = args?.onEvent as { onmessage?: (msg: unknown) => void }
        ch.onmessage?.({
          event: "headers",
          status: 200,
          statusText: "OK",
          finalUrl: "https://api.example.com/v1/chat",
          headers: [],
        })
        ch.onmessage?.({ event: "chunk", dataBase64: btoa("vault-ok") })
        ch.onmessage?.({ event: "end" })
        return undefined
      }
      throw new Error(`unexpected cmd: ${cmd}`)
    })
    vi.resetModules()
    vi.doMock("@tauri-apps/api/core", () => ({
      Channel: class MockChannel<T> {
        onmessage: ((msg: T) => void) | null = null
      },
      invoke: invokeMock,
    }))
    try {
      const freshMod = await import("./tauri-fetch")
      const rustFetch = freshMod.createRustSafeHttpFetch()
      const resRust = await rustFetch("https://api.example.com/v1/chat", {
        method: "POST",
        body: "{}",
        vaultAuth: {
          vaultKey: "llm-key:providerConfigs:anthropic.apiKey",
          headerName: "x-api-key",
        },
      })
      expect(await resRust.text()).toBe("vault-ok")
      expect(invokeMock).toHaveBeenCalledWith(
        "safe_http_fetch",
        expect.objectContaining({
          req: expect.objectContaining({
            url: "https://api.example.com/v1/chat",
            vaultAuth: {
              vaultKey: "llm-key:providerConfigs:anthropic.apiKey",
              headerName: "x-api-key",
            },
          }),
        }),
      )
    } finally {
      vi.doUnmock("@tauri-apps/api/core")
      vi.resetModules()
    }
  })

  it("Wave 2A: setRustAirGapMode returns enabled outside Tauri and invokes set_air_gap_mode inside Tauri", async () => {
    expect(await setRustAirGapMode(true)).toBe(true)
    expect(await setRustAirGapMode(false)).toBe(false)

    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "set_air_gap_mode") return Boolean(args?.enabled)
      if (cmd === "get_air_gap_mode") return true
      throw new Error(`unexpected cmd: ${cmd}`)
    })
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {
        invoke: invokeMock,
      },
    })
    vi.resetModules()
    vi.doMock("@tauri-apps/api/core", () => ({
      Channel: class MockChannel<T> {
        onmessage: ((msg: T) => void) | null = null
      },
      invoke: invokeMock,
    }))
    try {
      const freshMod = await import("./tauri-fetch")
      expect(await freshMod.setRustAirGapMode(true)).toBe(true)
      expect(await freshMod.setRustAirGapMode(false)).toBe(false)
      expect(await freshMod.getRustAirGapMode()).toBe(true)
      expect(invokeMock).toHaveBeenNthCalledWith(1, "set_air_gap_mode", { enabled: true })
      expect(invokeMock).toHaveBeenNthCalledWith(2, "set_air_gap_mode", { enabled: false })
      expect(invokeMock).toHaveBeenNthCalledWith(3, "get_air_gap_mode")
    } finally {
      vi.unstubAllGlobals()
      vi.doUnmock("@tauri-apps/api/core")
      vi.resetModules()
    }
  })

  it("FIX-1: withUrlGuard enforces redirect='error' without following 302 redirects", async () => {
    const innerFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://api.example.com/v2" },
      }),
    )
    const guarded = withUrlGuard(innerFetch)
    await expect(
      guarded("https://api.example.com/v1", { redirect: "error" }),
    ).rejects.toThrow(/Redirect blocked by redirect='error'/)
    expect(innerFetch).toHaveBeenCalledTimes(1)
  })

  it("FIX-1: createRustSafeHttpFetch forwards redirect='error', rejects mismatched finalUrl, and preserves finalUrl on Response", async () => {
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "safe_http_cancel") return true
      if (cmd === "safe_http_fetch") {
        const req = args?.req as { url: string; redirect?: string }
        const ch = args?.onEvent as { onmessage?: (msg: unknown) => void }
        if (req.url.endsWith("/redirected")) {
          ch.onmessage?.({
            event: "headers",
            status: 200,
            statusText: "OK",
            finalUrl: "https://other.example.com/target",
            headers: [],
          })
        } else {
          ch.onmessage?.({
            event: "headers",
            status: 200,
            statusText: "OK",
            finalUrl: "https://api.example.com/final-path",
            headers: [],
          })
          ch.onmessage?.({ event: "chunk", dataBase64: btoa("ok") })
          ch.onmessage?.({ event: "end" })
        }
        return undefined
      }
      throw new Error(`unexpected cmd: ${cmd}`)
    })
    vi.resetModules()
    vi.doMock("@tauri-apps/api/core", () => ({
      Channel: class MockChannel<T> {
        onmessage: ((msg: T) => void) | null = null
      },
      invoke: invokeMock,
    }))
    try {
      const freshMod = await import("./tauri-fetch")
      const rustFetch = freshMod.createRustSafeHttpFetch()

      await expect(
        rustFetch("https://api.example.com/redirected", { redirect: "error" }),
      ).rejects.toThrow(/Redirect blocked by redirect='error'/)

      expect(invokeMock).toHaveBeenCalledWith(
        "safe_http_fetch",
        expect.objectContaining({
          req: expect.objectContaining({
            url: "https://api.example.com/redirected",
            redirect: "error",
          }),
        }),
      )

      const okRes = await rustFetch("https://api.example.com/start")
      expect(okRes.url).toBe("https://api.example.com/final-path")
      expect(okRes.redirected).toBe(true)
    } finally {
      vi.doUnmock("@tauri-apps/api/core")
      vi.resetModules()
    }
  })

  it("Issue #209-11: 拦截 metadata.local / *.metadata.local 与云元数据主机，不被 *.local 豁免绕过", async () => {
    const fetchStub = vi.fn(async () => new Response("ok"))
    vi.stubGlobal("fetch", fetchStub)
    resetHttpFetchForTests()

    const httpFetch = await getHttpFetch()
    const blockedUrls = [
      "http://metadata.local/latest/meta-data",
      "http://foo.metadata.local/secret",
      "http://metadata.local./secret",
      "http://.local/invalid",
      "https://metadata.local/x",
      "https://metadata.goog/computeMetadata/v1/",
      "https://metadata.azure.com/metadata/instance",
      "https://instance-data/latest/meta-data",
    ]
    for (const url of blockedUrls) {
      expect(() => assertSafeUrl(url), `expected assertSafeUrl blocked: ${url}`).toThrow(/\[SEC-02\]/)
      expect(() => httpFetch(url), `expected httpFetch blocked: ${url}`).toThrow(/\[SEC-02\]/)
    }
    expect(fetchStub).not.toHaveBeenCalled()

    // 合法本地 mDNS 主机仍放行
    await expect(httpFetch("http://ollama.local:11434/v1/models")).resolves.toBeInstanceOf(Response)
    expect(fetchStub).toHaveBeenCalledTimes(1)
  })

  it("Issue #209-11: 浏览器回退路径强制执行 Air-Gap 拦截（仅放行回环，阻断公网/局域网/mDNS 及跨边界重定向）", async () => {
    const fetchStub = vi.fn(async () => new Response("ok", { status: 200 }))
    vi.stubGlobal("fetch", fetchStub)
    resetHttpFetchForTests()

    const mod = await import("./tauri-fetch")
    expect(await mod.getRustAirGapMode()).toBe(false)
    expect(await mod.setRustAirGapMode(true)).toBe(true)
    expect(await mod.getRustAirGapMode()).toBe(true)

    const httpFetch = await mod.getHttpFetch()
    const blockedInAirGap = [
      "https://api.openai.com/v1/chat/completions",
      "http://192.168.1.50:11434/api/tags",
      "http://10.0.0.5:8080/v1",
      "http://ollama.local:11434/api/tags",
    ]
    for (const url of blockedInAirGap) {
      expect(() => httpFetch(url), `expected Air-Gap blocked: ${url}`).toThrow(/\[AIR-GAP\]/)
    }
    expect(fetchStub).not.toHaveBeenCalled()

    // 严格回环仍放行
    await expect(httpFetch("http://127.0.0.1:11434/api/tags")).resolves.toBeInstanceOf(Response)
    await expect(httpFetch("http://localhost:11434/api/tags")).resolves.toBeInstanceOf(Response)
    await expect(httpFetch("http://[::1]:11434/api/tags")).resolves.toBeInstanceOf(Response)
    expect(fetchStub).toHaveBeenCalledTimes(3)

    // 3xx 从回环跳转至非回环地址在 Air-Gap 下同样阻断
    fetchStub.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "https://api.example.com/leak" },
      }),
    )
    await expect(httpFetch("http://127.0.0.1:11434/redirect")).rejects.toThrow(/\[AIR-GAP\]/)

    // 关闭 Air-Gap 后恢复正常公网 HTTPS 请求
    expect(await mod.setRustAirGapMode(false)).toBe(false)
    expect(await mod.getRustAirGapMode()).toBe(false)
    fetchStub.mockResolvedValueOnce(new Response("public-ok", { status: 200 }))
    await expect(httpFetch("https://api.example.com/v1")).resolves.toBeInstanceOf(Response)
  })
})
