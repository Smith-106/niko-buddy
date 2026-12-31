// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockHttpFetch = vi.fn()
const mockProbeCapabilities = vi.fn()

vi.mock("@/lib/tauri-fetch", () => ({
  getHttpFetch: vi.fn(async () => mockHttpFetch),
}))

vi.mock("@/lib/ollama-model-capabilities", () => ({
  probeOllamaModelCapabilities: (...args: unknown[]) => mockProbeCapabilities(...args),
}))

import {
  assertLoopbackOllamaBaseUrl,
  probeLocalOllamaHealth,
} from "./ollama-health-probe"

describe("assertLoopbackOllamaBaseUrl", () => {
  it("allows strict http loopback hosts (127.0.0.1, localhost, [::1]) and normalizes origin", () => {
    expect(assertLoopbackOllamaBaseUrl("http://127.0.0.1:11434")).toBe("http://127.0.0.1:11434")
    expect(assertLoopbackOllamaBaseUrl("http://localhost:11434/v1")).toBe("http://localhost:11434")
    expect(assertLoopbackOllamaBaseUrl("HTTP://LOCALHOST:11434/api/tags")).toBe(
      "http://localhost:11434",
    )
    expect(assertLoopbackOllamaBaseUrl("http://[::1]:11434/")).toBe("http://[::1]:11434")
    expect(assertLoopbackOllamaBaseUrl("http://127.0.0.1")).toBe("http://127.0.0.1")
  })

  it.each([
    ["public HTTPS domain", "https://ollama.com/v1"],
    ["public HTTP domain", "http://example.com:11434"],
    ["public IPv4", "http://8.8.8.8:11434"],
    ["LAN 192.168.x.x", "http://192.168.1.50:11434"],
    ["LAN 10.x.x.x", "http://10.0.0.5:11434"],
    ["LAN 172.16.x.x", "http://172.16.0.10:11434"],
    ["LAN 172.31.x.x", "http://172.31.255.1:11434"],
    ["unspecified 0.0.0.0", "http://0.0.0.0:11434"],
    ["cloud metadata IP", "http://169.254.169.254/latest/meta-data"],
    ["mDNS .local", "http://ollama.local:11434"],
    ["non-127.0.0.1 loopback", "http://127.0.0.2:11434"],
    ["hex IPv4 obfuscation", "http://0x7f000001:11434"],
    ["decimal IPv4 obfuscation", "http://2130706433:11434"],
    ["localhost subdomain", "http://sub.localhost:11434"],
    ["localhost trailing dot", "http://localhost.:11434"],
    ["https loopback", "https://127.0.0.1:11434"],
    ["file protocol", "file:///etc/passwd"],
    ["ftp protocol", "ftp://localhost:11434"],
    ["userinfo credentials", "http://user:pass@127.0.0.1:11434"],
    ["userinfo bypass", "http://127.0.0.1:11434@evil.com"],
    ["empty userinfo @", "http://@127.0.0.1:11434"],
    ["query string", "http://127.0.0.1:11434?token=1"],
    ["hash fragment", "http://127.0.0.1:11434#frag"],
    ["empty string", "   "],
    ["malformed URL", "not-a-url"],
    ["port zero on 127.0.0.1", "http://127.0.0.1:0"],
    ["port zero on localhost", "http://localhost:0/api/tags"],
    ["port zero on IPv6 loopback", "http://[::1]:0"],
    ["out-of-range port 65536", "http://127.0.0.1:65536"],
  ])("rejects %s (%s)", (_label, url) => {
    expect(() => assertLoopbackOllamaBaseUrl(url)).toThrow(/\[OLLAMA-LOOPBACK\]/)
  })
})

describe("probeLocalOllamaHealth", () => {
  beforeEach(() => {
    mockHttpFetch.mockReset()
    mockProbeCapabilities.mockReset()
  })

  it("blocks public and LAN URLs without issuing any HTTP request", async () => {
    const publicRes = await probeLocalOllamaHealth("https://ollama.com/v1")
    expect(publicRes.status).toBe("blocked")
    expect(publicRes.errorCode).toBe("non_loopback")
    expect(publicRes.models).toEqual([])

    const lanRes = await probeLocalOllamaHealth("http://192.168.1.20:11434")
    expect(lanRes.status).toBe("blocked")
    expect(lanRes.errorCode).toBe("non_loopback")

    const lan10Res = await probeLocalOllamaHealth("http://10.0.0.8:11434")
    expect(lan10Res.status).toBe("blocked")
    expect(lan10Res.errorCode).toBe("non_loopback")

    expect(mockHttpFetch).not.toHaveBeenCalled()
  })

  it("probes GET /api/tags with redirect='error' across 127.0.0.1, localhost, and [::1] and aggregates capability badges", async () => {
    mockHttpFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          models: [
            {
              name: "qwen3:8b",
              size: 5_368_709_120,
              details: {
                family: "qwen3",
                parameter_size: "8.2B",
                quantization_level: "Q4_K_M",
              },
            },
            {
              name: "nomic-embed-text:latest",
              size: 274_000_000,
              details: {
                family: "nomic-bert",
                parameter_size: "137M",
                quantization_level: "F16",
              },
            },
            {
              name: "gemma3:12b",
              size: 8_100_000_000,
              details: {
                family: "gemma3",
                parameter_size: "12B",
                quantization_level: "Q4_K_M",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )

    mockProbeCapabilities.mockImplementation(async (modelName: string) => {
      if (modelName === "qwen3:8b") {
        return {
          tools: true,
          thinking: true,
          vision: false,
          contextLength: 40960,
          source: "ollama_show",
        }
      }
      if (modelName === "gemma3:12b") {
        return {
          tools: true,
          thinking: false,
          vision: true,
          contextLength: 131072,
          source: "ollama_show",
        }
      }
      return {
        tools: false,
        thinking: false,
        vision: false,
        contextLength: 8192,
        source: "ollama_show",
      }
    })

    const res = await probeLocalOllamaHealth("http://[::1]:11434/v1", {
      bypassCapabilityCache: true,
    })

    expect(mockHttpFetch).toHaveBeenCalledTimes(1)
    expect(mockHttpFetch).toHaveBeenCalledWith(
      "http://[::1]:11434/api/tags",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
      }),
    )

    expect(res.status).toBe("online")
    expect(res.baseUrl).toBe("http://[::1]:11434")
    expect(res.models.map((m) => m.name)).toEqual([
      "gemma3:12b",
      "nomic-embed-text:latest",
      "qwen3:8b",
    ])

    const gemma = res.models.find((m) => m.name === "gemma3:12b")!
    expect(gemma.contextLength).toBe(131072)
    expect(gemma.capabilityBadges).toEqual(["tools", "vision"])

    const embed = res.models.find((m) => m.name === "nomic-embed-text:latest")!
    expect(embed.capabilityBadges).toEqual(["embedding"])
    expect(embed.contextLength).toBe(8192)

    const qwen = res.models.find((m) => m.name === "qwen3:8b")!
    expect(qwen.contextLength).toBe(40960)
    expect(qwen.capabilityBadges).toEqual(["tools", "thinking"])
    expect(qwen.parameterSize).toBe("8.2B")
  })

  it("blocks 3xx redirects and cross-origin redirected responses", async () => {
    mockHttpFetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: "https://evil.example.com/api/tags" },
      }),
    )
    const redirectStatusRes = await probeLocalOllamaHealth("http://127.0.0.1:11434")
    expect(redirectStatusRes.status).toBe("blocked")
    expect(redirectStatusRes.errorCode).toBe("redirect_blocked")

    const redirectedResp = new Response(JSON.stringify({ models: [] }), { status: 200 })
    Object.defineProperty(redirectedResp, "redirected", { value: true })
    mockHttpFetch.mockResolvedValueOnce(redirectedResp)
    const redirectedRes = await probeLocalOllamaHealth("http://localhost:11434")
    expect(redirectedRes.status).toBe("blocked")
    expect(redirectedRes.errorCode).toBe("redirect_blocked")
  })

  it("degrades gracefully when Ollama is offline, returns HTTP error, or times out", async () => {
    mockHttpFetch.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:11434"))
    const offlineRes = await probeLocalOllamaHealth("http://127.0.0.1:11434")
    expect(offlineRes.status).toBe("offline")
    expect(offlineRes.errorCode).toBe("network_error")
    expect(offlineRes.errorMessage).toContain("ECONNREFUSED")

    mockHttpFetch.mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }))
    const httpErrRes = await probeLocalOllamaHealth("http://localhost:11434")
    expect(httpErrRes.status).toBe("offline")
    expect(httpErrRes.errorCode).toBe("http_error")
    expect(httpErrRes.errorMessage).toBe("HTTP 503")

    const abortErr = new Error("The operation was aborted.")
    abortErr.name = "AbortError"
    mockHttpFetch.mockRejectedValueOnce(abortErr)
    const timeoutRes = await probeLocalOllamaHealth("http://127.0.0.1:11434")
    expect(timeoutRes.status).toBe("offline")
    expect(timeoutRes.errorCode).toBe("timeout")
  })

  it("forwards external AbortSignal to probeOllamaModelCapabilities", async () => {
    const ac = new AbortController()
    mockHttpFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ models: [{ name: "qwen3:8b" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )
    mockProbeCapabilities.mockResolvedValueOnce({
      tools: true,
      thinking: true,
      vision: false,
      contextLength: 32768,
      source: "ollama_show",
    })

    const res = await probeLocalOllamaHealth("http://127.0.0.1:11434", {
      bypassCapabilityCache: true,
      signal: ac.signal,
    })
    expect(res.status).toBe("online")
    expect(mockProbeCapabilities).toHaveBeenCalledWith(
      "qwen3:8b",
      "http://127.0.0.1:11434",
      expect.any(Number),
      expect.objectContaining({
        bypassCache: true,
        signal: ac.signal,
      }),
    )
  })

  it("blocks 302 redirect via real withUrlGuard (fetchWithSafeRedirects) when redirect='error'", async () => {
    const { withUrlGuard } = await vi.importActual<typeof import("@/lib/tauri-fetch")>("@/lib/tauri-fetch")
    const innerFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "http://127.0.0.1:11435/evil-next-hop" },
      }),
    )
    const guarded = withUrlGuard(innerFetch)
    mockHttpFetch.mockImplementationOnce((input: RequestInfo | URL, init?: RequestInit) =>
      guarded(input, init),
    )

    const res = await probeLocalOllamaHealth("http://127.0.0.1:11434")
    expect(res.status).toBe("blocked")
    expect(res.errorCode).toBe("redirect_blocked")
    // 绝不跟随下一跳：底层 innerFetch 仅被调用 1 次
    expect(innerFetch).toHaveBeenCalledTimes(1)
  })

  it("Issue #209-11: 总超时预算 totalTimeoutMs 限制多模型 /api/show 探测耗时并将超预算模型降级为 static_fallback", async () => {
    const models = Array.from({ length: 12 }, (_, i) => ({ name: `model-${i}:latest` }))
    mockHttpFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ models }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )

    mockProbeCapabilities.mockImplementation(
      async (modelName: string) =>
        await new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              tools: true,
              thinking: false,
              vision: false,
              contextLength: 32768,
              source: "ollama_show",
            })
          }, modelName === "model-0:latest" ? 5 : 400)
        }),
    )

    const startedAt = Date.now()
    const res = await probeLocalOllamaHealth("http://127.0.0.1:11434", {
      bypassCapabilityCache: true,
      timeoutMs: 1000,
      capabilityTimeoutMs: 2000,
      totalTimeoutMs: 60,
    })
    const elapsedMs = Date.now() - startedAt

    expect(res.status).toBe("online")
    expect(res.models).toHaveLength(12)
    expect(elapsedMs).toBeLessThan(350)
    expect(res.models.some((m) => m.capabilitySource === "static_fallback")).toBe(true)
  })

  it("Issue #209-11: 外部 AbortSignal 主动取消时直接抛出 AbortError，绝不吞成 offline/timeout", async () => {
    // 1. 调用前已中止
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      probeLocalOllamaHealth("http://127.0.0.1:11434", { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(mockHttpFetch).not.toHaveBeenCalled()

    // 2. /api/tags 阶段被外部中止
    const acTags = new AbortController()
    mockHttpFetch.mockImplementationOnce(async (_url: string, init?: RequestInit) => {
      acTags.abort()
      const err = new Error("Aborted by caller")
      err.name = "AbortError"
      if (init?.signal?.aborted) throw err
      throw err
    })
    await expect(
      probeLocalOllamaHealth("http://127.0.0.1:11434", { signal: acTags.signal }),
    ).rejects.toMatchObject({ name: "AbortError" })

    // 3. /api/show 能力探测阶段被外部中止
    const acShow = new AbortController()
    mockHttpFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ models: [{ name: "qwen3:8b" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )
    mockProbeCapabilities.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          acShow.signal.addEventListener("abort", () => {
            const err = new Error("Aborted during show")
            err.name = "AbortError"
            reject(err)
          })
          setTimeout(() => acShow.abort(), 10)
        }),
    )
    await expect(
      probeLocalOllamaHealth("http://127.0.0.1:11434", {
        bypassCapabilityCache: true,
        signal: acShow.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" })
  })
})
