import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"

const mockListDirectory = vi.fn<
  (path: string, options?: { maxDepth?: number }) => Promise<FileNode[]>
>()
const mockReadFile = vi.fn<(path: string) => Promise<string>>()
const mockSearchWikiFtsNative = vi.fn<
  (projectPath: string, query: string, limit?: number) => Promise<Array<{ path: string }> | null>
>()
const mockIsTauri = vi.fn<() => boolean>()
const mockSafeFetchWebPageViaRust = vi.fn<
  (
    url: string,
    maxRedirects?: number,
  ) => Promise<{
    status: number
    finalUrl?: string
    contentType?: string
    body?: string
  }>
>()
const mockGetHttpFetch = vi.fn<
  () => Promise<(url: string, init?: RequestInit) => Promise<Response>>
>()

vi.mock("@/commands/fs", () => ({
  listDirectory: (...args: [string, { maxDepth?: number }?]) => mockListDirectory(...args),
  readFile: (path: string) => mockReadFile(path),
}))

vi.mock("@/lib/novel/kernel", () => ({
  searchWikiFtsNative: (projectPath: string, query: string, limit?: number) =>
    mockSearchWikiFtsNative(projectPath, query, limit),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mockIsTauri(),
}))

vi.mock("@/commands/web-fetch", () => ({
  safeFetchWebPageViaRust: (url: string, maxRedirects?: number) =>
    mockSafeFetchWebPageViaRust(url, maxRedirects),
}))

vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
    getHttpFetch: () => mockGetHttpFetch(),
  }
})

import { readFile } from "@/commands/fs"
import {
  attachRunDirectoryCache,
  createRunDirectoryCache,
  isDefaultReadTextFile,
  readMarkdownResource,
  resolveRunDirectoryCache,
} from "./read-markdown-resource"
import { createReadWebPageTool } from "./read-web-page"
import { createSearchChaptersTool } from "./search-chapters"

function makeFileNode(name: string, path: string, isDir = false, children?: FileNode[]): FileNode {
  return {
    name,
    path,
    is_dir: isDir,
    ...(children !== undefined ? { children } : {}),
  }
}

interface ParsedWebPageResult {
  status: "ok" | "error"
  url: string
  title?: string
  content: string
  truncated: boolean
  message?: string
}

function parseWebResult(raw: string): ParsedWebPageResult {
  return JSON.parse(raw) as ParsedWebPageResult
}

describe("agent-tools-wave2 coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIsTauri.mockReturnValue(false)
    mockSearchWikiFtsNative.mockResolvedValue(null)
  })

  afterEach(() => {
    vi.useRealTimers()
    Reflect.deleteProperty(globalThis, "window")
  })

  describe("read-markdown-resource.ts", () => {
    it("caches directory listings, normalizes paths, handles errors, and invalidates properly", async () => {
      const baseList = vi.fn<(p: string, opts?: { maxDepth?: number }) => Promise<FileNode[]>>()
      const nodes = [makeFileNode("a.md", "/proj/wiki/a.md")]
      baseList.mockResolvedValueOnce(nodes)

      const cache = createRunDirectoryCache(baseList)
      const p1 = cache.listDirectory("/proj/wiki///")
      const p2 = cache.listDirectory("/proj/wiki")
      expect(p1).toBe(p2)
      await expect(p1).resolves.toEqual(nodes)
      expect(baseList).toHaveBeenCalledTimes(1)
      expect(baseList).toHaveBeenCalledWith("/proj/wiki///")

      // 根路径 "/" 归一化后为空时回退原始 dirPath，且带 maxDepth 使用独立缓存键
      baseList.mockResolvedValueOnce([])
      await expect(cache.listDirectory("/", { maxDepth: 1 })).resolves.toEqual([])
      expect(baseList).toHaveBeenLastCalledWith("/", { maxDepth: 1 })

      // 失败时会清理该缓存条目，下一次调用可重试
      baseList.mockRejectedValueOnce(new Error("boom"))
      await expect(cache.listDirectory("/proj/fail")).rejects.toThrow("boom")
      baseList.mockResolvedValueOnce(nodes)
      await expect(cache.listDirectory("/proj/fail")).resolves.toEqual(nodes)

      // in-flight 期间 invalidate：reject 不会误删新条目，且同步 invalidate 不会回写旧条目
      let rejectPending: ((err: Error) => void) | undefined
      baseList.mockImplementationOnce(
        () =>
          new Promise<FileNode[]>((_, reject) => {
            rejectPending = reject
          }),
      )
      const stalePromise = cache.listDirectory("/proj/stale")
      cache.invalidate()
      baseList.mockResolvedValueOnce(nodes)
      const freshPromise = cache.listDirectory("/proj/stale")
      rejectPending?.(new Error("stale fail"))
      await expect(stalePromise).rejects.toThrow("stale fail")
      await expect(freshPromise).resolves.toEqual(nodes)

      // 同步 invalidate 场景（capturedVersion !== version）
      const syncInvalidateCache = createRunDirectoryCache((_dir) => {
        syncInvalidateCache.invalidate()
        return Promise.resolve(nodes)
      })
      await expect(syncInvalidateCache.listDirectory("/proj/sync")).resolves.toEqual(nodes)

      // 默认参数使用 commands/fs 的 listDirectory
      mockListDirectory.mockResolvedValueOnce(nodes)
      const defaultCache = createRunDirectoryCache()
      await expect(defaultCache.listDirectory("/proj/default")).resolves.toEqual(nodes)
      expect(mockListDirectory).toHaveBeenCalledWith("/proj/default")
    })

    it("attaches and resolves run directory cache metadata and detects default readFile", async () => {
      const cache = createRunDirectoryCache(vi.fn().mockResolvedValue([]))
      const customRead = vi.fn().mockResolvedValue("hello")
      const wrappedCustom = attachRunDirectoryCache(customRead, cache, false)
      const wrappedDefault = attachRunDirectoryCache(readFile, cache, true)

      await expect(wrappedCustom("/proj/x.md")).resolves.toBe("hello")
      expect(customRead).toHaveBeenCalledWith("/proj/x.md")
      expect(resolveRunDirectoryCache(wrappedCustom)).toBe(cache)
      expect(resolveRunDirectoryCache(customRead)).toBeUndefined()
      expect(resolveRunDirectoryCache(undefined)).toBeUndefined()

      expect(isDefaultReadTextFile(undefined)).toBe(true)
      expect(isDefaultReadTextFile(readFile)).toBe(true)
      expect(isDefaultReadTextFile(wrappedDefault)).toBe(true)
      expect(isDefaultReadTextFile(wrappedCustom)).toBe(false)
      expect(isDefaultReadTextFile(customRead)).toBe(false)
    })

    it("resolves explicit relative/absolute paths, rejects unsafe paths, and mutates params", async () => {
      const baseDir = "/proj/wiki/outlines"
      const reader = vi.fn<(p: string) => Promise<string>>()

      // 非法显式路径：越界、编码穿越、驱动器相对路径、冒号、空片段、空 baseDir
      for (const badPath of [
        "../secret.md",
        "%2e%2e/secret.md",
        "C:relative.md",
        "bad:name.md",
        "././",
        "/other/dir/a.md",
      ]) {
        const res = await readMarkdownResource(baseDir, { path: badPath }, "大纲", reader)
        expect(res).toContain("文件路径必须位于大纲目录内")
      }
      expect(await readMarkdownResource("", { path: "a.md" }, "大纲", reader)).toContain(
        "文件路径必须位于大纲目录内",
      )

      // 合法相对路径 + 缺失 name 时自动回填 params.path 和 params.name
      reader.mockResolvedValueOnce("# 总纲正文")
      const relParams: Record<string, unknown> = { path: "设定/世界观.md" }
      expect(await readMarkdownResource(baseDir, relParams, "大纲", reader)).toBe("# 总纲正文")
      expect(relParams.path).toBe("/proj/wiki/outlines/设定/世界观.md")
      expect(relParams.name).toBe("世界观")

      // 合法绝对路径（位于 baseDir 内）且已有 name 时不覆盖 name
      reader.mockResolvedValueOnce("# 卷一正文")
      const absParams: Record<string, unknown> = {
        path: "/proj/wiki/outlines/卷一.md",
        name: "自定义卷名",
      }
      expect(await readMarkdownResource(baseDir, absParams, "大纲", reader)).toBe("# 卷一正文")
      expect(absParams.name).toBe("自定义卷名")

      // 缺少 name 与 path
      expect(await readMarkdownResource(baseDir, {}, "大纲", reader)).toBe(
        "错误：缺少大纲名称或文件路径",
      )

      // explicitPath 读失败且 basename 为空
      reader.mockRejectedValueOnce(new Error("EISDIR"))
      expect(await readMarkdownResource(baseDir, { path: "sub/" }, "大纲", reader)).toBe(
        "错误：缺少大纲名称或文件路径",
      )

      // queryName 为绝对路径或非法路径 -> directPath 为 null
      expect(
        await readMarkdownResource(baseDir, { name: "/abs/outside" }, "大纲", reader),
      ).toContain("文件路径必须位于大纲目录内")
      expect(
        await readMarkdownResource(baseDir, { name: "../escape" }, "大纲", reader),
      ).toContain("文件路径必须位于大纲目录内")

      // directPath 命中（带 .md 和不带 .md），并覆盖默认 readTextFile=readFile
      mockReadFile.mockResolvedValueOnce("default-read-content")
      const directParams: Record<string, unknown> = { name: "总纲.md" }
      expect(await readMarkdownResource(baseDir, directParams, "大纲")).toBe("default-read-content")
      expect(directParams.path).toBe("/proj/wiki/outlines/总纲.md")
    })

    it("falls back to directory scan, walks nested/unexpanded/maxDepth dirs, and handles directory & fuzzy matches", async () => {
      const baseDir = "/proj/wiki/outlines"
      const listDir = vi.fn<(p: string, opts?: { maxDepth?: number }) => Promise<FileNode[]>>()
      const rawRead = vi.fn<(p: string) => Promise<string>>()
      const cache = createRunDirectoryCache(listDir)
      const reader = attachRunDirectoryCache(rawRead, cache, false)

      const tree: FileNode[] = [
        makeFileNode("ignore.txt", `${baseDir}/ignore.txt`),
        makeFileNode("设定", `${baseDir}/设定`, true, [
          makeFileNode("角色卡.md", `${baseDir}/设定/角色卡.md`),
        ]),
        makeFileNode("空目录", `${baseDir}/空目录`, true, []),
        // 未展开子目录（children === undefined），触发并行补拉，含多层嵌套触及 depth >= maxDepth
        makeFileNode("未展开", `${baseDir}/未展开`, true),
      ]
      listDir.mockImplementation(async (dir) => {
        if (dir === baseDir) return tree
        if (dir === `${baseDir}/未展开`) {
          return [
            makeFileNode("第05章 开端.md", `${baseDir}/未展开/第05章 开端.md`),
            makeFileNode("序幕12章尾声.md", `${baseDir}/未展开/序幕12章尾声.md`),
            makeFileNode("重名A.md", `${baseDir}/未展开/重名A.md`),
            makeFileNode("重名B.md", `${baseDir}/未展开/重名B.md`),
            makeFileNode("越界.md", "/outside/越界.md"),
            makeFileNode("层2", `${baseDir}/未展开/层2`, true, [
              makeFileNode("层3", `${baseDir}/未展开/层2/层3`, true, [
                makeFileNode("层4过深", `${baseDir}/未展开/层2/层3/层4过深`, true),
              ]),
            ]),
          ]
        }
        return []
      })

      // 1. 匹配到非空目录
      rawRead.mockRejectedValue(new Error("ENOENT"))
      const dirHit = await readMarkdownResource(baseDir, { path: "设定" }, "大纲", reader)
      expect(dirHit).toContain("「设定」是目录，不是单个大纲")
      expect(dirHit).toContain("1. 角色卡")

      // 2. 匹配到空目录
      const emptyDirHit = await readMarkdownResource(baseDir, { name: "空目录" }, "大纲", reader)
      expect(emptyDirHit).toContain("目录下没有找到可读取的 .md 条目")

      // 3. 精确归一化匹配（100 分）
      rawRead.mockImplementation(async (p) => {
        if (p === `${baseDir}/设定/角色卡.md`) return "角色卡正文"
        if (p === `${baseDir}/未展开/第05章 开端.md`) return "第五章正文"
        if (p === `${baseDir}/未展开/序幕12章尾声.md`) return "第十二章正文"
        throw new Error("ENOENT")
      })
      const exactParams: Record<string, unknown> = { name: "《角色卡》" }
      expect(await readMarkdownResource(baseDir, exactParams, "大纲", reader)).toBe("角色卡正文")
      expect(exactParams.path).toBe(`${baseDir}/设定/角色卡.md`)

      // 4. extractChapterNumber 匹配（70 分：chapter 5 / ch 5 匹配 第05章）
      expect(await readMarkdownResource(baseDir, { name: "chapter 5" }, "大纲", reader)).toBe(
        "第五章正文",
      )
      expect(await readMarkdownResource(baseDir, { name: "ch-5" }, "大纲", reader)).toBe("第五章正文")

      // 5. 第N章 数字+章 匹配（60 分）
      expect(await readMarkdownResource(baseDir, { name: "第12章风波" }, "大纲", reader)).toBe(
        "第十二章正文",
      )

      // 6. 包含子串匹配（80 分）与平局回退候选列表
      expect(await readMarkdownResource(baseDir, { name: "角色" }, "大纲", reader)).toBe("角色卡正文")
      const tied = await readMarkdownResource(baseDir, { name: "重名" }, "大纲", reader)
      expect(tied).toContain("可用候选")
      expect(tied).toContain("重名A")

      // 7. 空归一化查询（score 0）与无匹配
      const symbolOnly = await readMarkdownResource(baseDir, { name: "---" }, "大纲", reader)
      expect(symbolOnly).toContain("可用候选")

      // 8. 唯一命中但路径越出 baseDir -> 拦截
      const escaped = await readMarkdownResource(baseDir, { name: "越界" }, "大纲", reader)
      expect(escaped).toContain("文件路径必须位于大纲目录内")

      // 9. 唯一命中但读取失败
      rawRead.mockRejectedValue(new Error("EACCES"))
      const readFailed = await readMarkdownResource(baseDir, { name: "角色卡" }, "大纲", reader)
      expect(readFailed).toContain("已匹配到大纲「角色卡」，但无法读取文件")

      // 10. listDirectory 抛错回退空候选列表（使用默认 listDirectory）
      mockListDirectory.mockRejectedValueOnce(new Error("disk error"))
      const noCandidates = await readMarkdownResource(
        baseDir,
        { name: "不存在条目" },
        "大纲",
        vi.fn().mockRejectedValue(new Error("ENOENT")),
      )
      expect(noCandidates).toBe("错误：无法读取大纲「不存在条目」，请确认文件存在")
    })
  })

  describe("search-chapters.ts", () => {
    it("handles missing keyword, directory listing failure, empty matches, and failed reads", async () => {
      const tool = createSearchChaptersTool("/proj/wiki/chapters")
      expect(await tool.execute({ keyword: "   " })).toContain("缺少搜索关键词")
      expect(await tool.execute({})).toContain("缺少搜索关键词")

      mockListDirectory.mockRejectedValueOnce(new Error("no dir"))
      expect(await tool.execute({ keyword: "主角" })).toContain("无法搜索章节目录")

      mockListDirectory.mockResolvedValueOnce([
        makeFileNode("sub", "/proj/wiki/chapters/sub", true),
        makeFileNode("note.txt", "/proj/wiki/chapters/note.txt"),
        makeFileNode("第1章.md", "/proj/wiki/chapters/第1章.md"),
        makeFileNode("第2章.md", "/proj/wiki/chapters/第2章.md"),
      ])
      mockReadFile.mockResolvedValueOnce("这里没有匹配内容")
      mockReadFile.mockRejectedValueOnce(new Error("read fail"))
      const notFoundWithErr = await tool.execute({ keyword: "宝剑" })
      expect(notFoundWithErr).toContain("未找到匹配章节：宝剑")
      expect(notFoundWithErr).toContain("已搜索 1 个章节文件")
      expect(notFoundWithErr).toContain("另有 1 个章节读取失败")

      mockListDirectory.mockResolvedValueOnce([
        makeFileNode("第1章.md", "/proj/wiki/chapters/第1章.md"),
      ])
      mockReadFile.mockResolvedValueOnce("普通内容")
      const notFoundClean = await tool.execute({ keyword: "宝剑" })
      expect(notFoundClean).not.toContain("读取失败")
    })

    it("formats content snippets (short/middle) and filename-only snippets (empty/short/long) via directory cache", async () => {
      const listDir = vi.fn().mockResolvedValue([
        makeFileNode("第1章 龙渊.md", "/proj/wiki/chapters/第1章 龙渊.md"),
        makeFileNode("第2章 龙渊空.md", "/proj/wiki/chapters/第2章 龙渊空.md"),
        makeFileNode("第3章 龙渊长.md", "/proj/wiki/chapters/第3章 龙渊长.md"),
        makeFileNode("第10章.md", "/proj/wiki/chapters/第10章.md"),
      ])
      const cache = createRunDirectoryCache(listDir)
      const contents: Record<string, string> = {
        "/proj/wiki/chapters/第1章 龙渊.md": "短正文无词",
        "/proj/wiki/chapters/第2章 龙渊空.md": "   \n\t  ",
        "/proj/wiki/chapters/第3章 龙渊长.md": "长".repeat(200),
        "/proj/wiki/chapters/第10章.md": `${"前".repeat(100)}龙渊${"后".repeat(100)}`,
      }
      const wrapped = attachRunDirectoryCache(
        async (p) => contents[p] ?? "",
        cache,
        false,
      )
      const tool = createSearchChaptersTool("/proj/wiki/chapters", wrapped)
      const output = await tool.execute({ keyword: "龙渊" })

      expect(output).toContain("1. 第1章 龙渊")
      expect(output).toContain("命中位置：文件名")
      expect(output).toContain("命中片段：短正文无词")
      expect(output).toContain("命中片段：（章节内容为空）")
      expect(output).toContain(`${"长".repeat(160)}...`)
      expect(output).toContain("4. 第10章")
      expect(output).toContain("命中位置：正文")
      expect(output).toContain("...前")
      expect(output).toContain("后...")
    })

    it("uses native FTS fast-path in Tauri when >12 chapters, covering full hit, fallback remaining scan, empty FTS, and non-matching dir", async () => {
      mockIsTauri.mockReturnValue(true)
      const makeChapters = (dir: string, count: number) =>
        Array.from({ length: count }, (_, idx) =>
          makeFileNode(`第${idx + 1}章.md`, `${dir}/第${idx + 1}章.md`),
        )

      // 1. FTS 命中部分 + 剩余扫描补齐并按原章节顺序重排 + 达到 MAX_RESULTS(10) 截断 + 读取失败提示
      const chapters15 = makeChapters("/proj/QM/chapters", 15)
      chapters15[13] = makeFileNode("第14章 秘境.md", "/proj/QM/chapters/第14章 秘境.md")
      mockListDirectory.mockResolvedValueOnce(chapters15)
      mockSearchWikiFtsNative.mockResolvedValueOnce([{ path: "/proj/QM/chapters/第15章.md" }])
      mockReadFile.mockImplementation(async (p) => {
        if (p.endsWith("第12章.md")) throw new Error("corrupt")
        if (p.endsWith("第14章 秘境.md")) return "无关键词但标题命中"
        return "正文出现秘境线索"
      })
      const toolQm = createSearchChaptersTool("/proj/QM/chapters/")
      const resPartial = await toolQm.execute({ keyword: "秘境" })
      expect(mockSearchWikiFtsNative).toHaveBeenCalledWith("/proj", "秘境", 40)
      expect(resPartial).toContain("1. 第1章")
      expect(resPartial).toContain("仅显示前 10 条匹配结果。")
      // 第15章在排序后位于最后或被前10条纳入，检查重排正确：第1章在第14章前
      expect(resPartial.indexOf("第1章")).toBeLessThan(resPartial.indexOf("第14章 秘境"))

      // 2. FTS 命中直接满足 10 条（无需扫 remaining），同时第12个文件读取失败
      const chapters14 = makeChapters("/proj/wiki/chapters", 14)
      mockListDirectory.mockResolvedValueOnce(chapters14)
      mockSearchWikiFtsNative.mockResolvedValueOnce(
        chapters14.slice(0, 11).map((f) => ({ path: f.path })),
      )
      mockReadFile.mockImplementation(async (p) => {
        if (p.endsWith("第1章.md")) throw new Error("io fail")
        return "灵泉"
      })
      const toolWiki = createSearchChaptersTool("/proj/wiki/chapters")
      const resFull = await toolWiki.execute({ keyword: "灵泉" })
      expect(resFull).toContain("仅显示前 10 条匹配结果。")
      expect(resFull).toContain("另有 1 个章节读取失败")

      // 3. FTS 返回不匹配的外部路径 -> candidateFiles 为空 -> 回退全量扫描
      mockListDirectory.mockResolvedValueOnce(chapters14)
      mockSearchWikiFtsNative.mockResolvedValueOnce([{ path: "/proj/wiki/other/x.md" }])
      mockReadFile.mockResolvedValue("灵石")
      const resFallbackEmptyCandidates = await toolWiki.execute({ keyword: "灵石" })
      expect(resFallbackEmptyCandidates).toContain("1. 第1章")

      // 4. FTS 返回 null -> 回退全量扫描
      mockListDirectory.mockResolvedValueOnce(chapters14)
      mockSearchWikiFtsNative.mockResolvedValueOnce(null)
      mockReadFile.mockResolvedValue("灵石")
      const resFallbackNull = await toolWiki.execute({ keyword: "灵石" })
      expect(resFallbackNull).toContain("1. 第1章")

      // 5. chaptersDir 不符合 /(wiki|QM)/chapters 路径规则 -> deriveProjectPathFromChaptersDir 返回 null
      const customDir = "/custom/flat/dir"
      mockListDirectory.mockResolvedValueOnce(makeChapters(customDir, 13))
      mockReadFile.mockResolvedValue("剑意")
      const toolCustom = createSearchChaptersTool(customDir)
      const resCustom = await toolCustom.execute({ keyword: "剑意" })
      expect(resCustom).toContain("剑意")
    })
  })

  describe("read-web-page.ts", () => {
    it("rejects invalid URLs, credentials, and private/reserved hosts (SSRF)", async () => {
      const tool = createReadWebPageTool({ fetchPage: vi.fn() })

      expect(parseWebResult(await tool.execute({ url: "" })).status).toBe("error")
      expect(parseWebResult(await tool.execute({ url: "ftp://example.com/a" })).message).toContain(
        "只支持 http 或 https",
      )
      expect(parseWebResult(await tool.execute({ url: "not-a-url" })).status).toBe("error")

      const withCreds = parseWebResult(
        await tool.execute({ url: "https://user:pass@example.com/page" }),
      )
      expect(withCreds.status).toBe("error")
      expect(withCreds.message).toContain("用户名或密码")

      const privHost = parseWebResult(await tool.execute({ url: "http://127.0.0.1/secret" }))
      expect(privHost.status).toBe("error")
      expect(privHost.message).toContain("内网或保留地址")
    })

    it("handles pre-aborted signals, mid-flight aborts, and fetch timeouts", async () => {
      const tool = createReadWebPageTool({
        fetchPage: vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          text: () => new Promise<string>(() => {}),
        }),
      })

      // 已取消（Error reason）
      const ac1 = new AbortController()
      ac1.abort(new Error("custom cancel"))
      const r1 = parseWebResult(await tool.execute({ url: "https://example.com" }, ac1.signal))
      expect(r1.status).toBe("error")
      expect(r1.message).toContain("custom cancel")

      // 已取消（非 Error reason：read-web-page 统一映射为“网页读取已取消”）
      const ac2 = new AbortController()
      ac2.abort("plain-abort-reason")
      const r2 = parseWebResult(await tool.execute({ url: "https://example.com" }, ac2.signal))
      expect(r2.status).toBe("error")
      expect(r2.message).toContain("网页读取已取消")

      // 读 body 期间中止（Error reason 与 string reason）
      const ac3 = new AbortController()
      const pending3 = tool.execute({ url: "https://example.com" }, ac3.signal)
      await Promise.resolve()
      ac3.abort(new Error("aborted while reading"))
      expect(parseWebResult(await pending3).message).toContain("aborted while reading")

      const ac4 = new AbortController()
      const pending4 = tool.execute({ url: "https://example.com" }, ac4.signal)
      await Promise.resolve()
      ac4.abort("string abort")
      expect(parseWebResult(await pending4).message).toContain("string abort")

      // 计时器超时触发（20s）
      vi.useFakeTimers()
      const timeoutTool = createReadWebPageTool({
        fetchPage: async (_url, init) => ({
          ok: true,
          status: 200,
          text: () =>
            new Promise<string>((_, reject) => {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
            }),
        }),
      })
      const timeoutPending = timeoutTool.execute({ url: "https://example.com/slow" })
      await vi.advanceTimersByTimeAsync(20_000)
      const timeoutRes = parseWebResult(await timeoutPending)
      expect(timeoutRes.status).toBe("error")
      expect(timeoutRes.message).toContain("网页读取超时")

      // response.text() 正常失败（promise reject 路径）
      vi.useRealTimers()
      const rejectTextTool = createReadWebPageTool({
        fetchPage: async () => ({
          ok: true,
          status: 200,
          text: async () => {
            throw new Error("stream broken")
          },
        }),
      })
      expect(
        parseWebResult(await rejectTextTool.execute({ url: "https://example.com/err" })).message,
      ).toContain("stream broken")

      // signal 在 fetchPage 返回前被中止，覆盖 raceWithAbortSignal 入口已 aborted 分支
      const ac5 = new AbortController()
      const preAbortedBodyTool = createReadWebPageTool({
        fetchPage: async () => {
          ac5.abort("")
          return {
            ok: true,
            status: 200,
            text: async () => "never",
          }
        },
      })
      expect(
        parseWebResult(await preAbortedBodyTool.execute({ url: "https://example.com" }, ac5.signal))
          .message,
      ).toContain("网页读取已取消")
    })

    it("uses Rust safeFetchWebPageViaRust when Tauri bridge is active", async () => {
      Object.defineProperty(globalThis, "window", {
        value: { __TAURI_INTERNALS__: {} },
        configurable: true,
      })
      const tool = createReadWebPageTool()

      // 非 2xx
      mockSafeFetchWebPageViaRust.mockResolvedValueOnce({
        status: 403,
        finalUrl: "https://example.com/denied",
      })
      const errRes = parseWebResult(await tool.execute({ url: "https://example.com/a" }))
      expect(errRes.status).toBe("error")
      expect(errRes.url).toBe("https://example.com/denied")
      expect(errRes.message).toContain("403")

      // 非 2xx 且无 finalUrl
      mockSafeFetchWebPageViaRust.mockResolvedValueOnce({ status: 199 })
      const errRes2 = parseWebResult(await tool.execute({ url: "https://example.com/b" }))
      expect(errRes2.url).toBe("https://example.com/b")

      // 2xx 成功（缺失可选字段回退）
      mockSafeFetchWebPageViaRust.mockResolvedValueOnce({
        status: 200,
        body: "plain text body",
      })
      const okRes = parseWebResult(
        await tool.execute({ url: "https://example.com/ok", maxChars: "100" }),
      )
      expect(okRes.status).toBe("ok")
      expect(okRes.content).toBe("plain text body")
      expect(okRes.truncated).toBe(false)
    })

    it("handles HTTP redirects, fail-closed checks, non-ok status, HTML stripping, entities, and pre-slice truncation", async () => {
      const fetchMock = vi.fn()
      mockGetHttpFetch.mockResolvedValue(fetchMock)
      const tool = createReadWebPageTool()

      // 1. opaqueredirect
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 0,
        type: "opaqueredirect",
        text: async () => "",
      })
      expect(
        parseWebResult(await tool.execute({ url: "https://example.com/opaque" })).message,
      ).toContain("opaqueredirect")

      // 2. 3xx 缺 Location
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: { get: () => null },
        text: async () => "",
      })
      expect(
        parseWebResult(await tool.execute({ url: "https://example.com/noloc" })).message,
      ).toContain("缺少 Location")

      // 3. 3xx 无效 Location URL
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: { get: () => "http://[::1" },
        text: async () => "",
      })
      expect(
        parseWebResult(await tool.execute({ url: "https://example.com/badloc" })).message,
      ).toContain("网页重定向目标无效")

      // 4. 3xx 非 http/https 协议
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: { get: () => "file:///etc/passwd" },
        text: async () => "",
      })
      expect(
        parseWebResult(await tool.execute({ url: "https://example.com/proto" })).message,
      ).toContain("网页重定向目标协议无效")

      // 5. 3xx 指向内网地址 -> SSRF 拦截
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: { get: () => "http://127.0.0.1/admin" },
        text: async () => "",
      })
      expect(
        parseWebResult(await tool.execute({ url: "https://example.com/ssrf" })).message,
      ).toContain("内网或保留地址")

      // 6. 3xx 超过 5 次重定向上限
      fetchMock.mockResolvedValue({
        ok: false,
        status: 302,
        headers: { get: () => "/loop" },
        text: async () => "",
      })
      expect(
        parseWebResult(await tool.execute({ url: "https://example.com/loop" })).message,
      ).toContain("重定向次数超过上限")

      // 7. 合法重定向后 500 错误
      fetchMock.mockReset()
      fetchMock
        .mockResolvedValueOnce({
          ok: false,
          status: 301,
          headers: { get: () => "/final" },
          text: async () => "",
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          text: async () => "Internal Error",
        })
      const http500 = parseWebResult(await tool.execute({ url: "https://example.com/start" }))
      expect(http500.url).toBe("https://example.com/final")
      expect(http500.message).toContain("500")

      // 8. HTML 实体解码、script/style 剥离、无 headers 检测、maxChars 边界
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: (k: string) => (k === "content-type" ? "text/html; charset=utf-8" : null) },
        text: async () =>
          "<html><head><title>A &amp; B &lt;C&gt; &quot;D&quot; &#39;E&#39;&nbsp;F</title>" +
          "<style>.x{color:red}</style></head><body><script>evil()</script><p>Hello   World</p></body></html>",
      })
      const htmlRes = parseWebResult(
        await tool.execute({ url: "https://example.com/html", maxChars: 99999 }),
      )
      expect(htmlRes.status).toBe("ok")
      expect(htmlRes.title).toBe(`A & B <C> "D" 'E' F`)
      expect(htmlRes.content).toBe(`A & B <C> "D" 'E' F Hello World`)
      expect(htmlRes.truncated).toBe(false)

      // 9. 超长 HTML 触发 pre-slice，且 <title> 位于窗口外（rawText 尾部）并截断
      const hugePadding = `<div class="pad">${" ".repeat(125_000)}</div>`
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => `<html><body>${hugePadding}<p>正文</p><title>尾标题</title></body></html>`,
      })
      const hugeRes = parseWebResult(
        await tool.execute({ url: "https://example.com/huge", maxChars: 0 }),
      )
      expect(hugeRes.status).toBe("ok")
      expect(hugeRes.title).toBe("尾标题")
      expect(hugeRes.truncated).toBe(true)
      expect(hugeRes.message).toContain("已截断")

      // 10. 纯文本截断与无 <title> HTML
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => "text/plain" },
        text: async () => "abcdefghij",
      })
      const plainTrunc = parseWebResult(
        await tool.execute({ url: "https://example.com/txt", maxChars: 5 }),
      )
      expect(plainTrunc.content).toBe("abcde")
      expect(plainTrunc.truncated).toBe(true)
      expect(plainTrunc.title).toBeUndefined()

      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => "text/html" },
        text: async () => "<body>Only body</body>",
      })
      const noTitle = parseWebResult(await tool.execute({ url: "https://example.com/notitle" }))
      expect(noTitle.title).toBeUndefined()
      expect(noTitle.content).toBe("Only body")
    })
  })
})
