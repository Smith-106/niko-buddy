import { describe, expect, it, vi } from "vitest"
import { createReadWebPageTool } from "./read-web-page"

describe("createReadWebPageTool", () => {
  it("拒绝非 http/https 地址并返回中文错误", async () => {
    const tool = createReadWebPageTool({
      fetchPage: vi.fn(),
    })

    const raw = await tool.execute({ url: "file:///C:/secret.txt" })
    const result = JSON.parse(raw)

    expect(result.status).toBe("error")
    expect(result.message).toContain("只支持 http 或 https")
  })

  it("读取 HTML 时移除脚本、样式和标签，并保留标题", async () => {
    const tool = createReadWebPageTool({
      fetchPage: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => "text/html; charset=utf-8" },
        text: async () => `
          <html>
            <head><title>黄蓉资料</title><style>.x{color:red}</style></head>
            <body><script>alert(1)</script><h1>黄蓉</h1><p>桃花岛主黄药师之女。</p></body>
          </html>
        `,
      }),
    })

    const raw = await tool.execute({ url: "https://example.com/huang-rong" })
    const result = JSON.parse(raw)

    expect(result.status).toBe("ok")
    expect(result.title).toBe("黄蓉资料")
    expect(result.content).toContain("黄蓉")
    expect(result.content).toContain("桃花岛主黄药师之女。")
    expect(result.content).not.toContain("alert")
    expect(result.content).not.toContain(".x")
  })

  it("正文超过 maxChars 时截断并标记 truncated", async () => {
    const tool = createReadWebPageTool({
      fetchPage: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => "text/plain" },
        text: async () => "一二三四五六七八九十",
      }),
    })

    const raw = await tool.execute({ url: "https://example.com/text", maxChars: 4 })
    const result = JSON.parse(raw)

    expect(result.status).toBe("ok")
    expect(result.content).toBe("一二三四")
    expect(result.truncated).toBe(true)
    expect(result.message).toContain("已截断")
  })
})

describe("createReadWebPageTool 覆盖补齐", () => {
  it("URL 构造失败时同样返回无效地址错误", async () => {
    const tool = createReadWebPageTool({ fetchPage: vi.fn() })

    const raw = await tool.execute({ url: "http://[::1" })
    const result = JSON.parse(raw)

    expect(result.status).toBe("error")
    expect(result.url).toBe("http://[::1")
    expect(result.message).toContain("只支持 http 或 https")
  })

  it("非 200 响应返回 HTTP 状态码错误", async () => {
    const tool = createReadWebPageTool({
      fetchPage: vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        headers: { get: () => "text/html" },
        text: async () => "Service Unavailable",
      }),
    })

    const raw = await tool.execute({ url: "https://example.com/down" })
    const result = JSON.parse(raw)

    expect(result.status).toBe("error")
    expect(result.url).toBe("https://example.com/down")
    expect(result.content).toBe("")
    expect(result.truncated).toBe(false)
    expect(result.message).toContain("HTTP 状态码：503")
  })

  it("抓取抛错返回读取失败并携带原因", async () => {
    const tool = createReadWebPageTool({
      fetchPage: vi.fn().mockRejectedValue(new Error("boom-conn-UNIQUE")),
    })

    const raw = await tool.execute({ url: "https://example.com/flaky" })
    const result = JSON.parse(raw)

    expect(result.status).toBe("error")
    expect(result.url).toBe("https://example.com/flaky")
    expect(result.content).toBe("")
    expect(result.message).toContain("boom-conn-UNIQUE")
  })

  it("非法 maxChars 回退默认 6000 并截断", async () => {
    const tool = createReadWebPageTool({
      fetchPage: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => "text/plain" },
        text: async () => "文".repeat(7000),
      }),
    })

    const raw = await tool.execute({ url: "https://example.com/long", maxChars: -5 })
    const result = JSON.parse(raw)

    expect(result.status).toBe("ok")
    expect(result.content).toHaveLength(6000)
    expect(result.truncated).toBe(true)
  })

  it("超大 maxChars 按 20000 封顶", async () => {
    const tool = createReadWebPageTool({
      fetchPage: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => "text/plain" },
        text: async () => "文".repeat(21000),
      }),
    })

    const raw = await tool.execute({ url: "https://example.com/huge", maxChars: 999999 })
    const result = JSON.parse(raw)

    expect(result.content).toHaveLength(20000)
    expect(result.truncated).toBe(true)
  })

  it("纯文本无 HTML 标记时标题为空且保留折叠后正文", async () => {
    const tool = createReadWebPageTool({
      fetchPage: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "第一段\n\n第二段",
      }),
    })

    const raw = await tool.execute({ url: "https://example.com/plain" })
    const result = JSON.parse(raw)

    expect(result.status).toBe("ok")
    expect(result.title).toBeUndefined()
    expect(result.content).toBe("第一段 第二段")
    expect(result.truncated).toBe(false)
  })
})

// 生产装配不注入 deps.fetchPage（见 src/lib/agent/tools/index.ts：createReadWebPageTool()），
// 所以「回落到 getHttpFetch」才是线上真正走的那条通路，必须单独覆盖。
describe("createReadWebPageTool 默认取数通路（未注入 fetchPage）", () => {
  it("回落到 getHttpFetch 并真的发出带 Accept 的 GET", async () => {
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => ({
        ok: true,
        status: 200,
        headers: { get: () => "text/plain" },
        text: async () => "回退通路正文",
      }),
    )
    vi.stubGlobal("fetch", fetchSpy)

    try {
      const tool = createReadWebPageTool()
      const raw = await tool.execute({ url: "https://example.com/fallback" })
      const result = JSON.parse(raw)

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://example.com/fallback")
      expect(fetchSpy.mock.calls[0]![1]).toMatchObject({ method: "GET", redirect: "manual" })
      // Accept 头必须透传到真实 fetch（否则服务端可能返回非 HTML，正文抽取退化）。
      expect(JSON.stringify(fetchSpy.mock.calls[0]![1]?.headers)).toContain("text/html")
      expect(result.status).toBe("ok")
      expect(result.content).toBe("回退通路正文")
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("createReadWebPageTool 严格公网 SSRF 防护（禁用 LL-1）", () => {
  it("禁止 localhost、127/8、169.254/16、10/8、172.16/12、192.168/16、CGNAT、::1、IPv4-mapped 与凭据 URL，且不发起请求", async () => {
    const fetchSpy = vi.fn()
    const tool = createReadWebPageTool({ fetchPage: fetchSpy })
    const blocked = [
      "http://localhost:11434/api/tags",
      "http://127.0.0.1:8080/admin",
      "https://169.254.169.254/latest/meta-data",
      "http://169.254.169.254/latest/meta-data",
      "http://10.0.0.1/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "https://100.64.0.1/",
      "http://[::1]:11434/",
      "https://[::ffff:127.0.0.1]/",
      "https://[fe80::1]/",
      "https://[fd00::1]/",
      "https://ollama.local/api",
      "https://user:pass@example.com/",
    ]
    for (const bad of blocked) {
      const result = JSON.parse(await tool.execute({ url: bad }))
      expect(result.status).toBe("error")
      expect(result.message).toContain("SSRF")
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("对 response.type === opaqueredirect fail-closed 拦截", async () => {
    const tool = createReadWebPageTool({
      fetchPage: vi.fn().mockResolvedValue({
        ok: false,
        status: 0,
        type: "opaqueredirect",
        headers: { get: () => null },
        text: async () => "",
      }),
    })
    const result = JSON.parse(await tool.execute({ url: "https://example.com/redir" }))
    expect(result.status).toBe("error")
    expect(result.message).toContain("opaqueredirect")
  })

  it("手动跟踪 3xx 重定向：拒绝指向内网/云元数据目标，放行公网目标", async () => {
    const fetchMock = vi.fn(
      async (
        target: string,
      ): Promise<{
        ok: boolean
        status: number
        headers: { get: (h: string) => string | null }
        text: () => Promise<string>
      }> => {
        if (target === "https://example.com/start") {
        return {
          ok: false,
          status: 302,
          headers: { get: (h: string) => (h.toLowerCase() === "location" ? "http://169.254.169.254/latest/meta-data" : null) },
          text: async () => "",
        }
      }
      if (target === "https://example.com/ok-redir") {
        return {
          ok: false,
          status: 301,
          headers: { get: (h: string) => (h.toLowerCase() === "location" ? "https://example.com/final" : null) },
          text: async () => "",
        }
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => "text/plain" },
        text: async () => "公网终页",
      }
    })
    const tool = createReadWebPageTool({ fetchPage: fetchMock })

    const blockedRes = JSON.parse(await tool.execute({ url: "https://example.com/start" }))
    expect(blockedRes.status).toBe("error")
    expect(blockedRes.message).toContain("SSRF")
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const okRes = JSON.parse(await tool.execute({ url: "https://example.com/ok-redir" }))
    expect(okRes.status).toBe("ok")
    expect(okRes.url).toBe("https://example.com/final")
    expect(okRes.content).toBe("公网终页")
  })

  it("在 Tauri 桌面桥存在时通过 typed wrapper 处理非 200 状态码并透传错误", async () => {
    const invokeMock = vi.fn(async () => ({
      status: 404,
      finalUrl: "https://example.com/missing",
      contentType: "text/html",
      body: "Not Found",
    }))
    vi.resetModules()
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} })
    vi.doMock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))

    try {
      const mod = await import("./read-web-page")
      const tool = mod.createReadWebPageTool()
      const result = JSON.parse(await tool.execute({ url: "https://example.com/missing" }))
      expect(invokeMock).toHaveBeenCalledWith("safe_fetch_web_page", {
        url: "https://example.com/missing",
        maxRedirects: 5,
      })
      expect(result.status).toBe("error")
      expect(result.message).toContain("404")
    } finally {
      vi.doUnmock("@tauri-apps/api/core")
      vi.unstubAllGlobals()
      vi.resetModules()
    }
  })

  it("在 Tauri 桌面桥存在时经 safe_fetch_web_page IPC 抓取并校验状态", async () => {
    const invokeMock = vi.fn(async () => ({
      status: 200,
      finalUrl: "https://example.com/rust-ok",
      contentType: "text/html",
      body: "<html><head><title>Rust标题</title></head><body>公网正文</body></html>",
    }))
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} })
    vi.resetModules()
    vi.doMock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))

    try {
      const mod = await import("./read-web-page")
      const tool = mod.createReadWebPageTool()
      const result = JSON.parse(await tool.execute({ url: "https://example.com/rust" }))
      expect(invokeMock).toHaveBeenCalledWith("safe_fetch_web_page", {
        url: "https://example.com/rust",
        maxRedirects: 5,
      })
      expect(result.status).toBe("ok")
      expect(result.title).toBe("Rust标题")
      expect(result.content).toContain("公网正文")
    } finally {
      vi.doUnmock("@tauri-apps/api/core")
      vi.unstubAllGlobals()
      vi.resetModules()
    }
  })
})
