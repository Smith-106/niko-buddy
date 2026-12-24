// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { RetrievalGraph, RetrievalNode } from "@/lib/graph-relevance"
import type { SearchResult } from "@/lib/search"
import type { SearchApiConfig } from "@/types/app-config"
import type { FileNode } from "@/types/wiki"

const defaultMocks = vi.hoisted(() => ({
  fileExists: vi.fn<(p: string) => Promise<boolean>>(async () => false),
  listDirectory: vi.fn<(p: string, opts?: { maxDepth?: number }) => Promise<FileNode[]>>(async () => []),
  readFile: vi.fn<(p: string) => Promise<string>>(async () => ""),
  searchWiki: vi.fn<(...args: unknown[]) => Promise<SearchResult[]>>(async () => []),
  buildRetrievalGraph: vi.fn<(...args: unknown[]) => Promise<RetrievalGraph>>(async () => ({
    dataVersion: 1,
    nodes: new Map(),
  })),
  webSearch: vi.fn<(...args: unknown[]) => Promise<Array<{ title: string; url: string; snippet: string; source: string }>>>(async () => []),
  readWebPageExecute: vi.fn<(args: { url: string; maxChars?: number }) => Promise<string>>(async () =>
    JSON.stringify({ status: "ok", url: "https://example.com", title: "Default", content: "Body", truncated: false }),
  ),
  optionalWikiState: undefined as
    | { dataVersion?: number; offlineMode?: boolean; searchApiConfig?: SearchApiConfig }
    | undefined,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: (p: string) => defaultMocks.fileExists(p),
    listDirectory: (p: string, opts?: { maxDepth?: number }) => defaultMocks.listDirectory(p, opts),
    readFile: (p: string) => defaultMocks.readFile(p),
  }
})

vi.mock("@/lib/search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/search")>()
  return {
    ...actual,
    searchWiki: (...args: unknown[]) => defaultMocks.searchWiki(...args),
  }
})

vi.mock("@/lib/graph-relevance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/graph-relevance")>()
  return {
    ...actual,
    buildRetrievalGraph: (...args: unknown[]) => defaultMocks.buildRetrievalGraph(...args),
  }
})

vi.mock("@/lib/web-search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/web-search")>()
  return {
    ...actual,
    webSearch: (...args: unknown[]) => defaultMocks.webSearch(...args),
  }
})

vi.mock("@/lib/agent/tools/read-web-page", () => ({
  createReadWebPageTool: () => ({
    execute: (args: { url: string; maxChars?: number }) => defaultMocks.readWebPageExecute(args),
  }),
}))

vi.mock("@/lib/novel/host-port", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/host-port")>()
  return {
    ...actual,
    getOptionalWikiState: () => defaultMocks.optionalWikiState as ReturnType<typeof actual.getOptionalWikiState>,
  }
})

import {
  handleKnowledgeWebOp,
  runKnowledgeList,
  runKnowledgeRead,
  runKnowledgeSearch,
  runWebReadPage,
  runWebSearch,
  type KnowledgeWebToolDeps,
} from "./knowledge-web-tools"
import {
  handleStateRequest,
  PROJECT_DRIFT_ERROR_PREFIX,
  PROJECT_DRIFT_EXEMPT_OPS,
  type StateBridgeDeps,
} from "./state-bridge"

beforeEach(() => {
  vi.clearAllMocks()
  defaultMocks.optionalWikiState = undefined
  defaultMocks.fileExists.mockResolvedValue(false)
  defaultMocks.listDirectory.mockResolvedValue([])
  defaultMocks.readFile.mockResolvedValue("")
  defaultMocks.searchWiki.mockResolvedValue([])
  defaultMocks.buildRetrievalGraph.mockResolvedValue({ dataVersion: 1, nodes: new Map() })
  defaultMocks.webSearch.mockResolvedValue([])
  defaultMocks.readWebPageExecute.mockResolvedValue(
    JSON.stringify({ status: "ok", url: "https://example.com", title: "Default", content: "Body", truncated: false }),
  )
})

const PROJECT = "/books/demo"

function makeGraphNode(overrides: Partial<RetrievalNode> & { id: string; path: string }): RetrievalNode {
  return {
    title: overrides.id,
    type: "entity",
    sources: [],
    outLinks: new Set<string>(),
    inLinks: new Set<string>(),
    relationEdges: [],
    ...overrides,
  }
}

function makeBridgeDeps(overrides: Partial<StateBridgeDeps> = {}): StateBridgeDeps {
  return {
    readProjectPath: () => PROJECT,
    loadStatus: vi.fn(async () => ({}) as never),
    listChapters: vi.fn(async () => []),
    readFileText: vi.fn(async () => ""),
    readSetting: vi.fn(() => null),
    startPipeline: vi.fn(async () => ({}) as never),
    startPipelineBatch: vi.fn(async () => ({}) as never),
    startDirectorAdvance: vi.fn(async () => ({}) as never),
    startOutlineGeneration: vi.fn(async () => ({}) as never),
    upsertCharacter: vi.fn(async () => ({}) as never),
    readPipeline: vi.fn(() => null),
    writeChapterDraft: vi.fn(async () => ({}) as never),
    onDraftWritten: vi.fn(),
    listDrafts: vi.fn(async () => []),
    readDraft: vi.fn(async () => null),
    resolveFormalPath: vi.fn(async () => ({}) as never),
    inspectContext: vi.fn(async () => ({}) as never),
    writeSetting: vi.fn(() => ({}) as never),
    ...overrides,
  }
}

describe("runKnowledgeSearch", () => {
  it("runs hybrid wiki search with 1-hop KG relatedPages and supplemental sources/purpose matches", async () => {
    const wikiResults: SearchResult[] = [
      {
        path: `${PROJECT}/wiki/entities/lin-mo.md`,
        title: "林墨",
        snippet: "林墨在第三章觉醒青莲剑意。",
        titleMatch: true,
        score: 0.9123456,
        images: [],
      },
      {
        path: "/other/outside.md",
        title: "越界文档",
        snippet: "应当被过滤掉",
        titleMatch: false,
        score: 0.99,
        images: [],
      },
    ]

    const graph: RetrievalGraph = {
      dataVersion: 4,
      nodes: new Map<string, RetrievalNode>([
        [
          "lin-mo",
          makeGraphNode({
            id: "lin-mo",
            title: "林墨",
            path: `${PROJECT}/wiki/entities/lin-mo.md`,
            outLinks: new Set(["qinglian-sect"]),
          }),
        ],
        [
          "qinglian-sect",
          makeGraphNode({
            id: "qinglian-sect",
            title: "青莲宗",
            type: "concept",
            path: `${PROJECT}/wiki/concepts/qinglian-sect.md`,
            inLinks: new Set(["lin-mo"]),
          }),
        ],
      ]),
    }

    const sourceTree: FileNode[] = [
      {
        name: "notes",
        path: `${PROJECT}/sources/notes`,
        is_dir: true,
        children: [
          { name: "lore.txt", path: `${PROJECT}/sources/notes/lore.txt`, is_dir: false, mtime_ms: 100 },
          { name: "poster.png", path: `${PROJECT}/sources/notes/poster.png`, is_dir: false, mtime_ms: 101 },
          { name: ".hidden.md", path: `${PROJECT}/sources/notes/.hidden.md`, is_dir: false, mtime_ms: 102 },
        ],
      },
    ]

    const deps: KnowledgeWebToolDeps = {
      searchWiki: vi.fn(async () => wikiResults),
      buildRetrievalGraph: vi.fn(async () => graph),
      getDataVersion: () => 4,
      fileExists: vi.fn(async (p) => p === `${PROJECT}/purpose.md`),
      listDirectory: vi.fn(async () => sourceTree),
      readFileText: vi.fn(async (p) => {
        if (p === `${PROJECT}/purpose.md`) return "核心设定：青莲剑意贯穿全书主线。"
        if (p === `${PROJECT}/sources/notes/lore.txt`) return "资料摘录：青莲宗藏经阁记载了青莲剑意。"
        throw new Error("ENOENT")
      }),
    }

    const res = await runKnowledgeSearch(PROJECT, { query: "青莲剑意", topK: 5 }, deps)
    expect(res.searchMode).toBe("hybrid")
    expect(res.degradedReason).toBeUndefined()
    expect(res.hits.map((h) => h.relativePath)).toEqual([
      "wiki/entities/lin-mo.md",
      "purpose.md",
      "sources/notes/lore.txt",
    ])
    expect(res.hits[0]).toMatchObject({
      relativePath: "wiki/entities/lin-mo.md",
      section: "wiki",
      score: 0.912346,
      titleMatch: true,
    })
    expect(res.relatedPages).toEqual([
      expect.objectContaining({
        relativePath: "wiki/concepts/qinglian-sect.md",
        title: "青莲宗",
        type: "concept",
      }),
    ])
  })

  it("reports lexical_fallback when vector search degrades and honors includeVector=false / includeRelated=false / pathPrefix", async () => {
    const searchWikiMock = vi.fn(async (_pp, _q, opts) => {
      opts?.onDegraded?.({ stage: "vector", reason: "embedding_unconfigured" })
      return [
        {
          path: `${PROJECT}/wiki/entities/a.md`,
          title: "A",
          snippet: "match a",
          titleMatch: true,
          score: 0.5,
          images: [],
        },
        {
          path: `${PROJECT}/wiki/chapters/ch01.md`,
          title: "CH1",
          snippet: "should be excluded by prefix",
          titleMatch: false,
          score: 0.8,
          images: [],
        },
      ]
    })

    const fallbackRes = await runKnowledgeSearch(
      PROJECT,
      { query: "A", pathPrefix: "wiki/entities/", includeRelated: false },
      { searchWiki: searchWikiMock, listDirectory: vi.fn(async () => []), fileExists: vi.fn(async () => false) },
    )
    expect(fallbackRes.searchMode).toBe("lexical_fallback")
    expect(fallbackRes.degradedReason).toBe("embedding_unconfigured")
    expect(fallbackRes.hits.map((h) => h.relativePath)).toEqual(["wiki/entities/a.md"])
    expect(fallbackRes.relatedPages).toEqual([])

    const lexicalRes = await runKnowledgeSearch(
      PROJECT,
      { query: "A", includeVector: false, includeRelated: true },
      {
        searchWiki: vi.fn(async () => []),
        buildRetrievalGraph: vi.fn(async () => {
          throw new Error("graph boom")
        }),
        listDirectory: vi.fn(async () => []),
        fileExists: vi.fn(async () => false),
      },
    )
    expect(lexicalRes.searchMode).toBe("lexical")
    expect(lexicalRes.relatedPages).toEqual([])
  })

  it("handles purpose.md/sources-only pathPrefix and gracefully tolerates read/graph failures", async () => {
    const searchWikiSpy = vi.fn()
    const res = await runKnowledgeSearch(
      PROJECT,
      { query: "核心设定", pathPrefix: "purpose.md" },
      {
        searchWiki: searchWikiSpy,
        fileExists: vi.fn(async () => true),
        readFileText: vi.fn(async () => {
          throw new Error("permission denied")
        }),
      },
    )
    expect(searchWikiSpy).not.toHaveBeenCalled()
    expect(res.hits).toEqual([])
  })

  it("rejects malformed parameters and unsafe pathPrefix traversal attempts", async () => {
    await expect(runKnowledgeSearch(PROJECT, "bad")).rejects.toThrow("JSON 对象")
    await expect(runKnowledgeSearch(PROJECT, { query: "" })).rejects.toThrow("不能为空")
    await expect(runKnowledgeSearch(PROJECT, { query: "bad\nline" })).rejects.toThrow("控制字符")
    await expect(runKnowledgeSearch(PROJECT, { query: "ok", topK: 0 })).rejects.toThrow("1 到 20")
    await expect(runKnowledgeSearch(PROJECT, { query: "ok", topK: 1.5 })).rejects.toThrow("整数")
    await expect(runKnowledgeSearch(PROJECT, { query: "ok", includeVector: "yes" })).rejects.toThrow("布尔值")
    await expect(runKnowledgeSearch(PROJECT, { query: "ok", pathPrefix: "../secret" })).rejects.toThrow("非法路径段")
    await expect(runKnowledgeSearch(PROJECT, { query: "ok", pathPrefix: "/etc/passwd" })).rejects.toThrow("绝对路径")
    await expect(runKnowledgeSearch(PROJECT, { query: "ok", pathPrefix: "C:/books/wiki" })).rejects.toThrow("盘符")
    await expect(runKnowledgeSearch(PROJECT, { query: "ok", pathPrefix: "wiki/%2e%2e/secret" })).rejects.toThrow("编码越权")
    await expect(runKnowledgeSearch(PROJECT, { query: "ok", pathPrefix: ".novel/status.json" })).rejects.toThrow("仅允许访问")
    await expect(runKnowledgeSearch(PROJECT, { query: "ok", pathPrefix: "wiki/.git/config" })).rejects.toThrow("非法路径段")
    await expect(runKnowledgeSearch(PROJECT, { query: "ok", pathPrefix: "wiki/CON.md" })).rejects.toThrow("非法路径段")
  })
})

describe("runKnowledgeList", () => {
  it("lists wiki/sources/purpose, excludes drafts and dotfiles, truncates indexSummary, and respects limit", async () => {
    const deps: KnowledgeWebToolDeps = {
      listDirectory: vi.fn(async (dir) => {
        if (dir === `${PROJECT}/wiki`) {
          return [
            { name: "index.md", path: `${PROJECT}/wiki/index.md`, is_dir: false, mtime_ms: 10 },
            { name: ".secret.md", path: `${PROJECT}/wiki/.secret.md`, is_dir: false, mtime_ms: 11 },
            {
              name: "chapters",
              path: `${PROJECT}/wiki/chapters`,
              is_dir: true,
              children: [
                { name: "ch01.md", path: `${PROJECT}/wiki/chapters/ch01.md`, is_dir: false, mtime_ms: 20 },
                { name: "ch01.draft.md", path: `${PROJECT}/wiki/chapters/ch01.draft.md`, is_dir: false, mtime_ms: 21 },
              ],
            },
          ]
        }
        if (dir === `${PROJECT}/sources`) {
          return [{ name: "ref.md", path: `${PROJECT}/sources/ref.md`, is_dir: false, mtime_ms: 30 }]
        }
        throw new Error("ENOENT")
      }),
      fileExists: vi.fn(async () => true),
      readFileText: vi.fn(async () => "索引摘要".repeat(900)),
    }

    const res = await runKnowledgeList(PROJECT, { limit: 3 }, deps)
    expect(res.totalFiles).toBe(4)
    expect(res.returned).toBe(3)
    expect(res.truncated).toBe(true)
    expect(res.items.map((i) => i.relativePath)).toEqual([
      "purpose.md",
      "sources/ref.md",
      "wiki/chapters/ch01.md",
    ])
    expect(res.indexSummary).toContain("...(truncated)")
  })

  it("tolerates missing directories/index and supports includeIndexSummary=false", async () => {
    const res = await runKnowledgeList(
      PROJECT,
      { pathPrefix: "sources", includeIndexSummary: false },
      {
        listDirectory: vi.fn(async () => {
          throw new Error("ENOENT: no such file or directory")
        }),
        fileExists: vi.fn(async () => false),
      },
    )
    expect(res).toEqual({
      totalFiles: 0,
      returned: 0,
      truncated: false,
      items: [],
    })
  })
})

describe("runKnowledgeRead", () => {
  it("reads whitelisted files with offset/maxChars paging and rejects unsafe paths", async () => {
    const content = "A".repeat(250) + "B".repeat(150)
    const deps: KnowledgeWebToolDeps = {
      readFileText: vi.fn(async (p) => {
        if (p === `${PROJECT}/wiki/entities/hero.md`) return content
        if (p === `${PROJECT}/purpose.md`) return "目标文档"
        throw new Error("ENOENT: file not found")
      }),
    }

    const page1 = await runKnowledgeRead(
      PROJECT,
      { relativePath: "./wiki\\entities\\hero.md", offset: 0, maxChars: 250 },
      deps,
    )
    expect(page1).toEqual({
      relativePath: "wiki/entities/hero.md",
      totalChars: 400,
      offset: 0,
      returnedChars: 250,
      truncated: true,
      hasMore: true,
      content: "A".repeat(250),
    })

    const page2 = await runKnowledgeRead(
      PROJECT,
      { relativePath: "wiki/entities/hero.md", offset: 250, maxChars: 250 },
      deps,
    )
    expect(page2.hasMore).toBe(false)
    expect(page2.truncated).toBe(true)
    expect(page2.content).toBe("B".repeat(150))

    const purpose = await runKnowledgeRead(PROJECT, { relativePath: "purpose.md" }, deps)
    expect(purpose.content).toBe("目标文档")
    expect(purpose.truncated).toBe(false)

    await expect(runKnowledgeRead(PROJECT, { relativePath: "wiki/missing.md" }, deps)).rejects.toThrow("知识库文件不存在")
    await expect(
      runKnowledgeRead(PROJECT, { relativePath: "wiki/fail.md" }, { readFileText: vi.fn(async () => { throw new Error("EACCES") }) }),
    ).rejects.toThrow("读取知识库文件失败")
    await expect(runKnowledgeRead(PROJECT, { relativePath: "wiki/" }, deps)).rejects.toThrow("不能以 `/` 结尾")
    await expect(runKnowledgeRead(PROJECT, { relativePath: ".novel/status.json" }, deps)).rejects.toThrow("仅允许访问")
    await expect(runKnowledgeRead(PROJECT, { relativePath: "wiki/../secret.md" }, deps)).rejects.toThrow("非法路径段")
  })
})

describe("runWebSearch & runWebReadPage", () => {
  it("honors offlineMode, unconfigured states, and configured providers for runWebSearch", async () => {
    const offlineRes = await runWebSearch(
      { query: "宋代市井饮食" },
      { getOfflineMode: () => true },
    )
    expect(offlineRes.status).toBe("offline_blocked")
    expect(offlineRes.results).toEqual([])

    const noneRes = await runWebSearch(
      { query: "宋代市井饮食" },
      { getOfflineMode: () => false, getSearchApiConfig: () => ({ provider: "none", apiKey: "" }) },
    )
    expect(noneRes.status).toBe("unconfigured")
    expect(noneRes.message).toContain("设置 → 网页搜索")

    const emptyTavily = await runWebSearch(
      { query: "宋代市井饮食" },
      { getOfflineMode: () => false, getSearchApiConfig: () => ({ provider: "tavily", apiKey: "   " }) },
    )
    expect(emptyTavily.status).toBe("unconfigured")

    const emptySearx = await runWebSearch(
      { query: "宋代市井饮食" },
      { getOfflineMode: () => false, getSearchApiConfig: () => ({ provider: "searxng", apiKey: "", searXngUrl: "" }) },
    )
    expect(emptySearx.status).toBe("unconfigured")

    const webSearchMock = vi.fn(async () => [
      {
        title: "汴京夜市考",
        url: "https://example.com/song",
        snippet: "热汤面与羊肉泡馍 ".repeat(60),
        source: "tavily",
      },
      {
        title: "东京梦华录摘录",
        url: "https://example.com/dream",
        snippet: "夜市直至三更尽",
        source: "tavily",
      },
    ])
    const okRes = await runWebSearch(
      { query: "宋代市井饮食", maxResults: 1 },
      {
        getOfflineMode: () => false,
        getSearchApiConfig: () => ({ provider: "tavily", apiKey: "tvly-test-key" }),
        webSearch: webSearchMock,
      },
    )
    expect(okRes.status).toBe("ok")
    expect(okRes.provider).toBe("tavily")
    expect(okRes.resultCount).toBe(1)
    expect(okRes.results[0]!.snippet.length).toBeLessThanOrEqual(503)

    const searxOk = await runWebSearch(
      { query: "明代驿传" },
      {
        getOfflineMode: () => false,
        getSearchApiConfig: () => ({ provider: "searxng", apiKey: "", searXngUrl: "https://searx.example.com" }),
        webSearch: vi.fn(async () => []),
      },
    )
    expect(searxOk.status).toBe("ok")
    expect(searxOk.provider).toBe("searxng")
  })

  it("honors offlineMode, ok JSON, error JSON, and malformed JSON for runWebReadPage", async () => {
    const offline = await runWebReadPage(
      { url: "https://example.com/article" },
      { getOfflineMode: () => true },
    )
    expect(offline.status).toBe("offline_blocked")

    const ok = await runWebReadPage(
      { url: "https://example.com/article", maxChars: 500 },
      {
        getOfflineMode: () => false,
        readWebPage: vi.fn(async () =>
          JSON.stringify({
            status: "ok",
            url: "https://example.com/final",
            title: "示例文章",
            content: "正文内容",
            truncated: true,
          }),
        ),
      },
    )
    expect(ok).toEqual({
      status: "ok",
      url: "https://example.com/final",
      title: "示例文章",
      content: "正文内容",
      truncated: true,
    })

    const errJson = await runWebReadPage(
      { url: "https://example.com/404" },
      {
        getOfflineMode: () => false,
        readWebPage: vi.fn(async () => JSON.stringify({ status: "error", message: "HTTP 404" })),
      },
    )
    expect(errJson.status).toBe("error")
    expect(errJson.message).toBe("HTTP 404")

    const malformed = await runWebReadPage(
      { url: "https://example.com/bad" },
      {
        getOfflineMode: () => false,
        readWebPage: vi.fn(async () => "not-json"),
      },
    )
    expect(malformed.status).toBe("error")
    expect(malformed.message).toContain("网页读取返回格式异常")
  })
})

describe("handleStateRequest integration for knowledge & web ops", () => {
  it("marks web-search and web-read-page as project-drift-exempt and allows them with no open project", async () => {
    expect(PROJECT_DRIFT_EXEMPT_OPS.has("web-search")).toBe(true)
    expect(PROJECT_DRIFT_EXEMPT_OPS.has("web-read-page")).toBe(true)
    expect(PROJECT_DRIFT_EXEMPT_OPS.has("knowledge-search")).toBe(false)

    const deps = makeBridgeDeps({
      readProjectPath: () => "",
      webSearch: vi.fn(async (p) => ({ status: "ok", provider: "tavily", query: String(p.query), resultCount: 0, results: [] })),
      webReadPage: vi.fn(async (p) => ({ status: "ok", url: String(p.url), content: "body", truncated: false })),
    })

    const wsRes = await handleStateRequest(
      { id: "req-ws", op: "web-search", expectedProjectPath: "/other/book", params: { query: "test" } },
      deps,
    )
    expect(wsRes).toMatchObject({ ok: true, value: { status: "ok", query: "test" } })

    const wrRes = await handleStateRequest(
      { id: "req-wr", op: "web-read-page", expectedProjectPath: "/other/book", params: { url: "https://example.com" } },
      deps,
    )
    expect(wrRes).toMatchObject({ ok: true, value: { status: "ok", content: "body" } })

    const kbNoProject = await handleStateRequest(
      { id: "req-kb-none", op: "knowledge-search", params: { query: "test" } },
      deps,
    )
    expect(kbNoProject.ok).toBe(false)
  })

  it("dispatches knowledge-search/list/read with project binding and enforces expectedProjectPath drift check", async () => {
    const knowledgeSearch = vi.fn(async () => ({ query: "q", totalHits: 0, searchMode: "hybrid", hits: [], relatedPages: [] }))
    const knowledgeList = vi.fn(async () => ({ totalFiles: 0, returned: 0, truncated: false, items: [] }))
    const knowledgeRead = vi.fn(async () => ({ relativePath: "purpose.md", totalChars: 2, offset: 0, returnedChars: 2, truncated: false, hasMore: false, content: "ok" }))
    const deps = makeBridgeDeps({ knowledgeSearch, knowledgeList, knowledgeRead })

    const drift = await handleStateRequest(
      { id: "req-drift", op: "knowledge-list", expectedProjectPath: "/books/other", params: {} },
      deps,
    )
    expect(drift.ok).toBe(false)
    if (!drift.ok) expect(drift.error).toContain(PROJECT_DRIFT_ERROR_PREFIX)

    expect(await handleStateRequest({ id: "req-1", op: "knowledge-search", expectedProjectPath: PROJECT, params: { query: "q" } }, deps)).toMatchObject({ ok: true })
    expect(await handleStateRequest({ id: "req-2", op: "knowledge-list", expectedProjectPath: PROJECT, params: {} }, deps)).toMatchObject({ ok: true })
    expect(await handleStateRequest({ id: "req-3", op: "knowledge-read", expectedProjectPath: PROJECT, params: { relativePath: "purpose.md" } }, deps)).toMatchObject({ ok: true })
    expect(knowledgeSearch).toHaveBeenCalledWith(PROJECT, { query: "q" })
    expect(knowledgeList).toHaveBeenCalledWith(PROJECT, {})
    expect(knowledgeRead).toHaveBeenCalledWith(PROJECT, { relativePath: "purpose.md" })
  })

  it("exercises default dep wiring, edge validation, scoring tie-breakers, KG dedupe, and handleKnowledgeWebOp fallbacks", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      // 1. Input validation edge branches
      await expect(runKnowledgeSearch(PROJECT, { query: 123 })).rejects.toThrow("必须是非空字符串")
      await expect(runKnowledgeSearch(PROJECT, { query: "x".repeat(501) })).rejects.toThrow("超过最大长度")
      await expect(runKnowledgeSearch(PROJECT, { query: "ok", pathPrefix: 123 })).rejects.toThrow("必须是字符串")
      await expect(runKnowledgeSearch(PROJECT, { query: "ok", pathPrefix: `wiki/${"a".repeat(260)}` })).rejects.toThrow("路径长度")
      await expect(runKnowledgeSearch(PROJECT, { query: "ok", pathPrefix: "./" })).rejects.toThrow("不能为空")
      await expect(runKnowledgeRead("", { relativePath: "purpose.md" })).rejects.toThrow("越界")

      // 2. Default deps via runKnowledgeSearch: whitespace pathPrefix, sources/purpose sections, KG tie-breaking & dedupe, non-vector degrade
      defaultMocks.optionalWikiState = { dataVersion: 7, offlineMode: false }
      defaultMocks.searchWiki.mockImplementationOnce(async (_pp, _q, opts) => {
        ;(opts as { onDegraded?: (d: { stage: string; reason: string }) => void })?.onDegraded?.({
          stage: "lexical",
          reason: "ignored_non_vector",
        })
        return [
          { path: `${PROJECT}/wiki/entities/a.md`, title: "A", snippet: "a", titleMatch: true, score: 0.9, images: [] },
          { path: `${PROJECT}/wiki/entities/b.md`, title: "B", snippet: "b", titleMatch: false, score: 0.8, images: [] },
          { path: `${PROJECT}/sources/s.md`, title: "S", snippet: "s", titleMatch: false, score: 0.7, images: [] },
          { path: `${PROJECT}/purpose.md`, title: "P", snippet: "p", titleMatch: false, score: 0.6, images: [] },
          { path: `${PROJECT}/wiki/entities/.md`, title: "Dot", snippet: "dot", titleMatch: false, score: 0.5, images: [] },
        ]
      })
      defaultMocks.buildRetrievalGraph.mockResolvedValueOnce({
        dataVersion: 7,
        nodes: new Map<string, RetrievalNode>([
          [
            "a",
            makeGraphNode({
              id: "a",
              path: `${PROJECT}/wiki/entities/a.md`,
              outLinks: new Set(["b", "rel-z", "rel-a"]),
              relationEdges: [{ target: "rel-hi", relation: "ally" }],
            }),
          ],
          [
            "b",
            makeGraphNode({
              id: "b",
              path: `${PROJECT}/wiki/entities/b.md`,
              outLinks: new Set(["rel-z", "rel-out"]),
              relationEdges: [{ target: "rel-z", relation: "mentor" }],
            }),
          ],
          ["rel-a", makeGraphNode({ id: "rel-a", title: "RelA", path: `${PROJECT}/wiki/concepts/rel-a.md` })],
          ["rel-z", makeGraphNode({ id: "rel-z", title: "RelZ", path: `${PROJECT}/wiki/concepts/rel-z.md` })],
          ["rel-hi", makeGraphNode({ id: "rel-hi", title: "RelHi", path: `${PROJECT}/wiki/concepts/rel-hi.md` })],
          ["rel-out", makeGraphNode({ id: "rel-out", title: "Out", path: "/outside/rel-out.md" })],
        ]),
      })
      const multiRes = await runKnowledgeSearch(PROJECT, { query: "测试", pathPrefix: "   ", topK: 5 })
      expect(multiRes.searchMode).toBe("hybrid")
      expect(multiRes.hits.map((h) => h.section)).toEqual(["wiki", "wiki", "sources", "purpose", "wiki"])
      expect(multiRes.relatedPages.map((p) => p.relativePath)).toContain("wiki/concepts/rel-z.md")
      expect(multiRes.relatedPages.map((p) => p.relativePath)).not.toContain("wiki/entities/b.md")

      // 3. Empty graph + buildRetrievalGraph failure when wikiHits > 0
      const emptyGraphRes = await runKnowledgeSearch(
        PROJECT,
        { query: "测试", topK: 2 },
        {
          searchWiki: vi.fn(async () => [
            { path: `${PROJECT}/wiki/entities/a.md`, title: "A", snippet: "a", titleMatch: true, score: 0.9, images: [] },
          ]),
          buildRetrievalGraph: vi.fn(async () => ({ dataVersion: 1, nodes: new Map() })),
          listDirectory: vi.fn(async () => []),
          fileExists: vi.fn(async () => false),
        },
      )
      expect(emptyGraphRes.relatedPages).toEqual([])

      const errGraphRes = await runKnowledgeSearch(
        PROJECT,
        { query: "测试", topK: 2 },
        {
          searchWiki: vi.fn(async () => [
            { path: `${PROJECT}/wiki/entities/a.md`, title: "A", snippet: "a", titleMatch: true, score: 0.9, images: [] },
          ]),
          buildRetrievalGraph: vi.fn(async () => {
            throw new Error("graph fail")
          }),
          listDirectory: vi.fn(async () => []),
          fileExists: vi.fn(async () => false),
        },
      )
      expect(errGraphRes.relatedPages).toEqual([])

      // 4. Supplemental plain-text scoring: token-only match deep in text, punctuation-only fallback, no-match, read error, tie-breaker & higher score
      const longPad = "背景叙述。".repeat(60)
      const suppRes = await runKnowledgeSearch(
        PROJECT,
        { query: "玄铁 秘境", pathPrefix: "sources", topK: 6 },
        {
          listDirectory: vi.fn(async () => [
            { name: "empty-dir", path: `${PROJECT}/sources/empty-dir`, is_dir: true },
            { name: "README", path: `${PROJECT}/sources/README`, is_dir: false },
            { name: "outside.md", path: "/other/outside.md", is_dir: false },
            { name: "a-tie.txt", path: `${PROJECT}/sources/a-tie.txt`, is_dir: false, mtime_ms: Number.NaN },
            { name: "b-tie.txt", path: `${PROJECT}/sources/b-tie.txt`, is_dir: false },
            { name: "玄铁.md", path: `${PROJECT}/sources/玄铁.md`, is_dir: false },
            { name: "nomatch.md", path: `${PROJECT}/sources/nomatch.md`, is_dir: false },
            { name: "broken.md", path: `${PROJECT}/sources/broken.md`, is_dir: false },
          ]),
          readFileText: vi.fn(async (p) => {
            if (p.endsWith("broken.md")) throw new Error("EIO")
            if (p.endsWith("nomatch.md")) return "完全无关的段落内容"
            if (p.endsWith("玄铁.md")) return `${longPad}这里藏着玄铁 秘境的钥匙${longPad}`
            return `${longPad}只有秘境二字在此出现${longPad}`
          }),
        },
      )
      expect(suppRes.hits.map((h) => h.relativePath)).toEqual([
        "sources/玄铁.md",
        "sources/a-tie.txt",
        "sources/b-tie.txt",
      ])
      expect(suppRes.hits[1]!.snippet.startsWith("...")).toBe(true)
      expect(suppRes.hits[1]!.snippet.endsWith("...")).toBe(true)

      const punctRes = await runKnowledgeSearch(
        PROJECT,
        { query: "!!!", pathPrefix: "purpose.md" },
        {
          fileExists: vi.fn(async () => true),
          readFileText: vi.fn(async () => "重要提示!!!请牢记"),
        },
      )
      expect(punctRes.hits).toHaveLength(1)

      // 5. runKnowledgeList default params, non-missing listDir error, purpose exists error, short/empty/EIO index.md
      defaultMocks.listDirectory.mockRejectedValueOnce(new Error("EACCES: denied"))
      defaultMocks.readFile.mockResolvedValueOnce("简短索引")
      const listDefault = await runKnowledgeList(PROJECT)
      expect(listDefault.indexSummary).toBe("简短索引")

      const listWikiOnly = await runKnowledgeList(
        PROJECT,
        { pathPrefix: "wiki" },
        {
          listDirectory: vi.fn(async () => []),
          readFileText: vi.fn(async () => "   "),
        },
      )
      expect(listWikiOnly.indexSummary).toBeUndefined()

      const listPurposeErr = await runKnowledgeList(
        PROJECT,
        { pathPrefix: "purpose.md" },
        {
          fileExists: vi.fn(async () => {
            throw new Error("stat failed")
          }),
          readFileText: vi.fn(async () => {
            throw new Error("EIO disk error")
          }),
        },
      )
      expect(listPurposeErr.items).toEqual([])
      expect(listPurposeErr.indexSummary).toBeUndefined()

      // 6. runKnowledgeRead default readFileText
      defaultMocks.readFile.mockResolvedValueOnce("默认读取内容")
      const readDefault = await runKnowledgeRead(PROJECT, { relativePath: "purpose.md" })
      expect(readDefault.content).toBe("默认读取内容")

      // 7. runWebSearch & runWebReadPage default host-port store + serpapi + unknown provider + default readWebPage tool
      defaultMocks.optionalWikiState = undefined
      expect((await runWebSearch({ query: "无状态" })).status).toBe("unconfigured")
      expect((await runWebSearch({ query: "未知提供方" }, {
        getOfflineMode: () => false,
        getSearchApiConfig: () => ({ provider: "unknown" as unknown as SearchApiConfig["provider"], apiKey: "x" }),
      })).status).toBe("unconfigured")

      defaultMocks.optionalWikiState = {
        offlineMode: false,
        searchApiConfig: { provider: "serpapi", apiKey: "serp-secret" },
      }
      defaultMocks.webSearch.mockResolvedValueOnce([
        { title: "Serp", url: "https://example.com/s", snippet: "ok", source: "serpapi" },
      ])
      const serpRes = await runWebSearch({ query: "宋词" })
      expect(serpRes.status).toBe("ok")
      expect(serpRes.provider).toBe("serpapi")

      const readPageDefault = await runWebReadPage({ url: "https://example.com/default" })
      expect(readPageDefault).toMatchObject({ status: "ok", title: "Default", content: "Body" })

      defaultMocks.optionalWikiState = { offlineMode: true }
      expect((await runWebReadPage({ url: "https://example.com/off" })).status).toBe("offline_blocked")

      // 8. handleKnowledgeWebOp default runners (without deps.webSearch/knowledge* overrides) + listDirectory + unknown op
      defaultMocks.optionalWikiState = {
        offlineMode: false,
        searchApiConfig: { provider: "tavily", apiKey: "tvly-key" },
      }
      const rawDeps = makeBridgeDeps({
        readFileText: vi.fn(async () => "桥接正文"),
        listDirectory: vi.fn(async () => []),
      })
      expect((await handleKnowledgeWebOp({ id: "h1", op: "web-search", params: { query: "q" } }, rawDeps)).ok).toBe(true)
      expect((await handleKnowledgeWebOp({ id: "h2", op: "web-read-page", params: { url: "https://example.com" } }, rawDeps)).ok).toBe(true)
      expect((await handleKnowledgeWebOp({ id: "h3", op: "knowledge-search", params: { query: "q" } }, rawDeps)).ok).toBe(true)
      expect((await handleKnowledgeWebOp({ id: "h4", op: "knowledge-list" }, rawDeps)).ok).toBe(true)
      expect((await handleKnowledgeWebOp({ id: "h5", op: "knowledge-read", params: { relativePath: "purpose.md" } }, rawDeps)).ok).toBe(true)
      const unsupported = await handleKnowledgeWebOp({ id: "h6", op: "project-state" }, rawDeps)
      expect(unsupported).toEqual({ ok: false, error: "不支持的 op: project-state" })
    } finally {
      warnSpy.mockRestore()
    }
  })
})
