// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { StyleExemplar, StyleExemplarMarkType } from "@/lib/novel/de-ai"
import type { SearchResult } from "@/lib/search"

const mocked = vi.hoisted(() => ({
  loadStyleExemplars: vi.fn<() => Promise<StyleExemplar[]>>(async () => []),
  searchWiki: vi.fn<() => Promise<SearchResult[]>>(async () => []),
  listScopeFiles: vi.fn<() => Promise<Array<{ name: string; path: string }>>>(async () => []),
  listChapterDrafts: vi.fn<() => Promise<ChapterDraft[]>>(async () => []),
  readFile: vi.fn<(path: string) => Promise<string>>(async () => ""),
}))

vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  return {
    ...actual,
    loadStyleExemplars: mocked.loadStyleExemplars,
  }
})

vi.mock("@/lib/search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/search")>()
  return {
    ...actual,
    searchWiki: mocked.searchWiki,
  }
})

vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  return {
    ...actual,
    listScopeFiles: mocked.listScopeFiles,
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: mocked.listChapterDrafts,
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocked.readFile,
  }
})

import { runChapterSearch, runStyleExemplars } from "./atomic-read-tools-search"

beforeEach(() => {
  vi.clearAllMocks()
  mocked.loadStyleExemplars.mockResolvedValue([])
  mocked.searchWiki.mockResolvedValue([])
  mocked.listScopeFiles.mockResolvedValue([])
  mocked.listChapterDrafts.mockResolvedValue([])
})

describe("atomic-read-tools-search — style.exemplars 与 chapter.search 边缘分支覆盖", () => {
  it("runStyleExemplars 覆盖默认 loader、未知 markType 计数跳过与缺失 chapterId 过滤", async () => {
    mocked.loadStyleExemplars.mockResolvedValueOnce([
      {
        exemplarId: "ex-1",
        chapterId: undefined as unknown as string,
        markType: "style",
        text: "无章号样本",
        createdAt: "2026-12-01T00:00:00Z",
      },
      {
        exemplarId: "ex-2",
        chapterId: "CH-01",
        markType: "unknown_type" as unknown as StyleExemplarMarkType,
        text: "未知类型样本",
        createdAt: "2026-12-02T00:00:00Z",
      },
    ])

    const res = await runStyleExemplars("/proj", { chapterId: "ch-01" })
    expect(mocked.loadStyleExemplars).toHaveBeenCalledWith("/proj")
    expect(res.total).toBe(2)
    expect(res.filteredTotal).toBe(1)
    expect(res.items[0]?.exemplarId).toBe("ex-2")
    expect(res.countsByMarkType.style).toBe(1)
  })

  it("runChapterSearch 覆盖缺失 query、默认 deps 包装、纯符号分词回退与草稿多命中排序", async () => {
    await expect(runChapterSearch("/proj", {})).rejects.toThrow("需要非空字符串参数 query")

    // 无 depsOverrides：覆盖 searchWiki / listScopeFiles / listChapterDrafts 默认包装函数
    const defaultChapters = await runChapterSearch("/proj", { query: "---" })
    expect(defaultChapters.totalMatched).toBe(0)
    expect(mocked.searchWiki).toHaveBeenCalledTimes(1)
    expect(mocked.listScopeFiles).toHaveBeenCalledTimes(1)

    mocked.listChapterDrafts.mockResolvedValueOnce([
      { id: "d_b", chapterName: "番外篇", content: "这里藏着神秘钥匙。", createdAt: 1, status: "draft" },
      { id: "d_a", chapterName: "尾声篇", content: "这里藏着神秘钥匙。", createdAt: 2, status: "draft" },
      { id: "d_top", chapterName: "神秘钥匙之章", content: "神秘钥匙再次出现。", createdAt: 3, status: "draft" },
    ])
    const defaultDrafts = await runChapterSearch("/proj", { query: "神秘钥匙", scope: "drafts" })
    expect(mocked.listChapterDrafts).toHaveBeenCalledTimes(1)
    expect(defaultDrafts.results.map((r) => r.draftId)).toEqual(["d_top", "d_a", "d_b"])
    expect(defaultDrafts.results[1]?.chapterNumber).toBeNull()
    expect(defaultDrafts.results[0]?.titleMatch).toBe(true)
  })

  it("runChapterSearch 覆盖 .qm-drafts 分类、无数字/零号章名、范围过滤、长摘要截断与本地合并分支", async () => {
    const longUnrelated = "无关背景描述。".repeat(60)
    const wikiAll: SearchResult[] = [
      {
        path: "/proj/.qm-drafts/draft_9.md",
        title: "草稿命中",
        score: 50,
        titleMatch: false,
        snippet: longUnrelated,
        images: [],
      },
      {
        path: "/proj/wiki/chapters/第1章.md",
        title: "界外章",
        score: 40,
        titleMatch: false,
        snippet: "神秘钥匙",
        images: [],
      },
      {
        path: "/proj/wiki/entities/b.md",
        title: "实体B",
        score: 30,
        titleMatch: false,
        snippet: "神秘钥匙",
        images: [],
      },
      {
        path: "/proj/wiki/entities/a.md",
        title: "实体A",
        score: 30,
        titleMatch: false,
        snippet: "神秘钥匙",
        images: [],
      },
    ]
    const allRes = await runChapterSearch(
      "/proj",
      { query: "神秘钥匙", scope: "all", chapterStart: 2, chapterEnd: 5, contextChars: 20 },
      { searchWiki: async () => wikiAll },
    )
    expect(allRes.results.map((r) => r.sourceKind)).toEqual(["draft", "entity", "entity"])
    expect(allRes.results[0]?.snippet.endsWith("...")).toBe(true)
    expect(allRes.results[1]?.path).toBe("/proj/wiki/entities/a.md")
    expect(allRes.results[2]?.path).toBe("/proj/wiki/entities/b.md")

    // scope=chapters: 覆盖无数字章名、0 号章名、score<=0 跳过、已存在高分不降分、空 title 回退 existing.title 与无标题 markdown
    const files: Record<string, string> = {
      "/proj/wiki/chapters/序言.md": "无数字章节内容",
      "/proj/wiki/chapters/note-0.md": "零号章节内容",
      "/proj/wiki/chapters/第2章.md": "完全不匹配的正文",
      "/proj/wiki/chapters/第3章.md": "普通无标题正文含神秘钥匙",
      "/proj/wiki/chapters/.md": "不包含查询词但已在 wiki 命中",
    }
    const chRes = await runChapterSearch(
      "/proj",
      { query: "神秘钥匙", scope: "chapters" },
      {
        searchWiki: async () => [
          {
            path: "/proj/wiki/chapters/.md",
            title: "保留原题",
            score: 999,
            titleMatch: false,
            snippet: "旧摘要",
            images: [],
          },
        ],
        listChapters: async () => [
          { name: "序言.md", path: "/proj/wiki/chapters/序言.md" },
          { name: "note-0.md", path: "/proj/wiki/chapters/note-0.md" },
          { name: "第2章.md", path: "/proj/wiki/chapters/第2章.md" },
          { name: "第3章.md", path: "/proj/wiki/chapters/第3章.md" },
          { name: ".md", path: "/proj/wiki/chapters/.md" },
        ],
        readFileText: async (p) => files[p] ?? "",
      },
    )
    const kept = chRes.results.find((r) => r.path === "/proj/wiki/chapters/.md")
    expect(kept?.title).toBe("保留原题")
    expect(kept?.score).toBe(999)
    const plain = chRes.results.find((r) => r.path === "/proj/wiki/chapters/第3章.md")
    expect(plain?.title).toBe("第3章")

    // chapterStart 触发 inChapterRange(null) === false
    const rangedRes = await runChapterSearch(
      "/proj",
      { query: "内容", scope: "chapters", chapterStart: 1 },
      {
        searchWiki: async () => [],
        listChapters: async () => [{ name: "序言.md", path: "/proj/wiki/chapters/序言.md" }],
        readFileText: async () => "内容",
      },
    )
    expect(rangedRes.totalMatched).toBe(0)
  })
})
