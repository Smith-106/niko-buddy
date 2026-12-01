/**
 * sec-path-ssrf.spec.ts — SEC-PATH-SSRF 前端安全回归测试套件。
 *
 * 覆盖：
 * 1. isPathInside：Windows 盘符/UNC 大小写折叠、POSIX 大小写敏感、前缀碰撞与 .. 词法越狱拦截
 * 2. read_deduction / write_memory / readMarkdownResource：项目沙箱边界校验与编码穿越拦截
 * 3. tauri-fetch：LL-1 本地代理契约保留 + HTTPS 私网/保留网段（ULA/fe80/::/::ffff:/100.64）拦截
 * 4. read_web_page：零私网豁免 SSRF、redirect: "manual"、opaqueredirect fail-closed 与 3xx 重定向校验
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { isPathInside } from "@/lib/path-utils"
import { getHttpFetch, resetHttpFetchForTests } from "@/lib/tauri-fetch"
import { createReadDeductionTool } from "./read-deduction"
import { createWriteMemoryTool } from "./write-memory"
import { readMarkdownResource } from "./read-markdown-resource"
import { createReadWebPageTool } from "./read-web-page"
import { createWriteChapterTool } from "./write-chapter"
import { createWriteOutlineNodeTool } from "./write-outline-node"

const writeMemMocks = vi.hoisted(() => ({
  fileExists: vi.fn(async () => false),
  readFile: vi.fn(async () => ""),
  writeFileAtomic: vi.fn(async () => {}),
  listDirectory: vi.fn(async () => []),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: writeMemMocks.fileExists,
    readFile: writeMemMocks.readFile,
    writeFileAtomic: writeMemMocks.writeFileAtomic,
    listDirectory: writeMemMocks.listDirectory,
  }
})

const nativeFetch = globalThis.fetch

beforeEach(() => {
  vi.clearAllMocks()
  resetHttpFetchForTests()
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetHttpFetchForTests()
  globalThis.fetch = nativeFetch
})

describe("SEC-PATH-SSRF: 路径沙箱与工具越狱防护", () => {
  it("isPathInside 正确区隔 Windows/UNC 与 POSIX 大小写及前缀碰撞", () => {
    expect(isPathInside("C:\\Novel\\Book\\QM\\ch1.md", "c:/novel/book")).toBe(true)
    expect(isPathInside("\\\\NAS\\Share\\Book\\ch1.md", "//nas/share/book")).toBe(true)
    expect(isPathInside("/Users/Writer/book/a.md", "/users/writer/book")).toBe(false)
    expect(isPathInside("/book2/ch1.md", "/book")).toBe(false)
    expect(isPathInside("C:/book2/ch1.md", "C:/book")).toBe(false)
    expect(isPathInside("/book/a/../../other/ch1.md", "/book")).toBe(false)
    expect(isPathInside("C:/book/../../Windows/win.ini", "C:/book")).toBe(false)
    expect(isPathInside("/book/sub\0/ch1.md", "/book")).toBe(false)
  })

  it("read_deduction / write_memory / readMarkdownResource 一致拦截沙箱外与编码穿越路径", async () => {
    const readSpy = vi.fn(async () => "secret")
    const deductionTool = createReadDeductionTool(
      "/project/wiki/../.niko-buddy/simulations",
      readSpy,
    )
    expect(await deductionTool.execute({ path: "/etc/passwd" }, {} as never)).toContain("必须位于推演室目录内")
    expect(await deductionTool.execute({ path: "../status.json" }, {} as never)).toContain("必须位于推演室目录内")
    expect(await deductionTool.execute({ name: "../../secret" }, {} as never)).toContain("必须位于推演室目录内")
    expect(await deductionTool.execute({ path: "%2e%2e%2fsecret.json" }, {} as never)).toContain("必须位于推演室目录内")
    expect(readSpy).not.toHaveBeenCalled()

    const memoryTool = createWriteMemoryTool("/project/wiki/memory")
    expect(await memoryTool.generatePreview!({ name: "../../escape", content: "x" })).toContain("必须位于记忆目录内")
    expect(await memoryTool.execute({ name: "/tmp/pwn", content: "x" })).toContain("必须位于记忆目录内")
    expect(writeMemMocks.fileExists).not.toHaveBeenCalled()
    expect(writeMemMocks.writeFileAtomic).not.toHaveBeenCalled()

    const mdSpy = vi.fn(async () => "secret")
    expect(await readMarkdownResource("/project/wiki/outlines", { name: "../../.novel/status" }, "大纲", mdSpy)).toContain(
      "必须位于大纲目录内",
    )
    expect(await readMarkdownResource("/project/wiki/outlines", { path: "/project/wiki/Outlines/a.md" }, "大纲", mdSpy)).toContain(
      "必须位于大纲目录内",
    )
    expect(mdSpy).not.toHaveBeenCalled()
  })
})

describe("SEC-PATH-SSRF: tauri-fetch 与 read_web_page 出站防护", () => {
  it("tauri-fetch 保留 LL-1 本地代理能力并拓展 HTTPS 保留网段拦截", async () => {
    const fetchStub = vi.fn(async () => new Response("ok"))
    vi.stubGlobal("fetch", fetchStub)
    const httpFetch = await getHttpFetch()

    await expect(httpFetch("http://localhost:11434/v1/models")).resolves.toBeInstanceOf(Response)
    await expect(httpFetch("http://192.168.1.50:11434/v1/models")).resolves.toBeInstanceOf(Response)
    await expect(httpFetch("http://ollama.local:11434/v1/models")).resolves.toBeInstanceOf(Response)

    for (const blocked of [
      "https://[fc00::1]/x",
      "https://[fd12::1]/x",
      "https://[fe80::1]/x",
      "https://[::]/x",
      "https://[::ffff:127.0.0.1]/x",
      "https://100.64.0.1/x",
      "https://localhost./x",
    ]) {
      expect(() => httpFetch(blocked)).toThrow(/SSRF|private|reserved/)
    }
    expect(fetchStub).toHaveBeenCalledTimes(3)
  })

  it("read_web_page 拒绝 LL-1 本地 http 并拦截 opaqueredirect 与内网 3xx 跳转", async () => {
    const fetchMock = vi.fn(
      async (
        target: string,
      ): Promise<{
        ok: boolean
        status: number
        type?: string
        headers: { get: (h: string) => string | null }
        text: () => Promise<string>
      }> => {
        if (target === "https://example.com/opaque") {
        return {
          ok: false,
          status: 0,
          type: "opaqueredirect",
          headers: { get: () => null },
          text: async () => "",
        }
      }
      return {
        ok: false,
        status: 302,
        headers: { get: () => "http://127.0.0.1:8080/internal" },
        text: async () => "",
      }
    })
    const tool = createReadWebPageTool({ fetchPage: fetchMock })

    const localBlocked = JSON.parse(await tool.execute({ url: "http://127.0.0.1:11434/api/tags" }))
    expect(localBlocked.status).toBe("error")
    expect(localBlocked.message).toContain("SSRF")
    expect(fetchMock).not.toHaveBeenCalled()

    const opaque = JSON.parse(await tool.execute({ url: "https://example.com/opaque" }))
    expect(opaque.status).toBe("error")
    expect(opaque.message).toContain("opaqueredirect")

    const redirBlocked = JSON.parse(await tool.execute({ url: "https://example.com/302" }))
    expect(redirBlocked.status).toBe("error")
    expect(redirBlocked.message).toContain("SSRF")
  })

  it("阻断 IPv4/IPv6 扩展保留段与 write_chapter/write_outline_node 沙箱绕过", async () => {
    const fetchMock = vi.fn()
    const tool = createReadWebPageTool({ fetchPage: fetchMock })
    for (const badUrl of [
      "https://[::7f00:1]/",
      "https://[64:ff9b::127.0.0.1]/",
      "https://[2002:7f00:1::]/",
      "https://[2001:0000::1]/",
      "https://[100::1]/",
      "https://[::ffff:0:127.0.0.1]/",
      "https://192.0.0.1/",
      "https://198.18.0.1/",
      "https://198.51.100.1/",
      "https://203.0.113.1/",
      "https://240.0.0.1/",
    ]) {
      const blocked = JSON.parse(await tool.execute({ url: badUrl }))
      expect(blocked.status).toBe("error")
      expect(blocked.message).toContain("SSRF")
    }
    expect(fetchMock).not.toHaveBeenCalled()

    const chTool = createWriteChapterTool("/chapters", { draftMode: true, projectPath: "/proj" })
    expect(await chTool.execute({ name: "%2e%2e", content: "# x" })).toContain("无效的章节名称")
    expect(await chTool.execute({ name: "CON", content: "# x" })).toContain("无效的章节名称")
    const outTool = createWriteOutlineNodeTool("/outlines")
    expect(await outTool.execute({ outlineName: "x.md:ads", nodeTitle: "t", nodeContent: "c" })).toMatch(/^错误：/)
  })
})
