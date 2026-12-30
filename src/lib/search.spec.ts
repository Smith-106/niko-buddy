import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  searchWiki,
  tokenizeQuery,
  invalidateWikiSearchCache,
  readWikiFileCached,
} from "./search"
import type { FileNode } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  listDirectory: vi.fn(),
  wikiGetState: vi.fn(),
  searchByEmbedding: vi.fn(),
  rerankCandidates: vi.fn(),
  sanitizeEntitySlug: vi.fn((raw: string) => raw),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: mocks.readFile,
      listDirectory: mocks.listDirectory,
    
  }
})

vi.mock("@/lib/novel/graph-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/graph-adapter")>()
  return {
    ...actual,
      sanitizeEntitySlug: mocks.sanitizeEntitySlug,
    
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: { getState: mocks.wikiGetState },
    
  }
})

vi.mock("@/lib/embedding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding")>()
  return {
    ...actual,
      searchByEmbedding: mocks.searchByEmbedding,
    
  }
})

vi.mock("@/lib/rerank", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rerank")>()
  return {
    ...actual,
      rerankCandidates: mocks.rerankCandidates,
    
  }
})

const mdFile = (path: string, name: string): FileNode => ({
  path,
  name,
  is_dir: false,
  children: undefined,
})

const dirNode = (path: string, name: string, children: FileNode[]): FileNode => ({
  path,
  name,
  is_dir: true,
  children,
})

const PP = "C:/proj"

function defaultEmbeddingState(enabled = true, model = "text-embedding"): void {
  mocks.wikiGetState.mockReturnValue({ embeddingConfig: { enabled, model } })
}

describe("tokenizeQuery", () => {
  it("splits on whitespace and punctuation, lowercases, drops single chars and stop words", () => {
    expect(tokenizeQuery("Hello, WORLD！")).toEqual(["hello", "world"])
    expect(tokenizeQuery("the quick fox")).toEqual(["quick", "fox"])
    expect(tokenizeQuery("a b c")).toEqual([])
    expect(tokenizeQuery("2024-Q3 总资产。")).toContain("2024")
    expect(tokenizeQuery("2024-Q3 总资产。")).toContain("总资产")
  })

  it("splits CJK tokens into bigrams, chars and the original token", () => {
    expect(tokenizeQuery("默会知识")).toEqual(["默会", "会知", "知识", "默", "会", "知", "识", "默会知识"])
  })

  it("skips single-char stop words inside CJK tokens", () => {
    expect(tokenizeQuery("的的的")).toEqual(["的的", "的的的"])
  })

  it("deduplicates repeated tokens", () => {
    expect(tokenizeQuery("foo foo foo")).toEqual(["foo"])
  })
})

describe("searchWiki — guard and token pass", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    defaultEmbeddingState(false)
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.searchByEmbedding.mockResolvedValue([])
    mocks.rerankCandidates.mockResolvedValue([])
    // G8 (39 号修复): 模块级 wiki 缓存跨测试隔离
    invalidateWikiSearchCache()
  })

  it("returns [] for a blank query without touching the fs", async () => {
    await expect(searchWiki(PP, "   ")).resolves.toEqual([])
    expect(mocks.listDirectory).not.toHaveBeenCalled()
  })

  it("walks nested directories, scores files and extracts titles/images", async () => {
    mocks.listDirectory.mockResolvedValue([
      dirNode(`${PP}/wiki/sub`, "sub", [mdFile(`${PP}/wiki/sub/alpha.md`, "alpha.md")]),
      mdFile(`${PP}/wiki/attention.md`, "attention.md"),
      mdFile(`${PP}/wiki/notes.md`, "notes.md"),
      mdFile(`${PP}/wiki/plan.txt`, "plan.txt"),
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("alpha.md")) {
        return `---\ntitle: "阿尔法"\n---\n# 阿尔法\n\n![图1](img/a.png)\n![图1](img/a.png)\n![图2](img/b.png)\n\nattention 内容 alpha`
      }
      if (p.endsWith("attention.md")) return "# 注意力\n\n关于注意力机制的笔记。"
      return "# 笔记\n\n随便写点什么。"
    })

    const results = await searchWiki(PP, "attention", { includeVector: false })
    expect(results[0].path).toBe(`${PP}/wiki/attention.md`)
    expect(results[0].titleMatch).toBe(true)
    // RRF score for token rank 1
    expect(results[0].score).toBeCloseTo(1 / 61)
    expect(results[1].title).toBe("阿尔法")
    expect(results[1].images).toEqual([
      { url: "img/a.png", alt: "图1" },
      { url: "img/b.png", alt: "图2" },
    ])
    // plan.txt is not .md so it is skipped; notes.md does not match at all
    expect(results).toHaveLength(2)
  })

  it("keeps a file whose only signal is a content token, anchoring the snippet on it", async () => {
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
    mocks.readFile.mockResolvedValue("标题以下全是内容 alpha 出现在这里")
    const [r] = await searchWiki(PP, "alpha beta", { includeVector: false })
    expect(r).toBeDefined()
    expect(r.titleMatch).toBe(false)
    expect(r.snippet).toContain("alpha")
    expect(r.score).toBeCloseTo(1 / 61) // single result at token rank 1
  })

  it("skips files whose readFile throws and omits non-matching files", async () => {
    mocks.listDirectory.mockResolvedValue([
      mdFile(`${PP}/wiki/a.md`, "a.md"),
      mdFile(`${PP}/wiki/b.md`, "b.md"),
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("a.md")) throw new Error("boom")
      return "完全没有相关内容的页面"
    })
    const results = await searchWiki(PP, "attention", { includeVector: false })
    expect(results).toEqual([])
  })

  it("tolerates a missing wiki directory and a phrase-only punctuation query", async () => {
    mocks.listDirectory.mockRejectedValue(new Error("no wiki"))
    await expect(searchWiki(PP, "，，", { includeVector: false })).resolves.toEqual([])
  })

  it("scores files against an empty phrase without matching anything", async () => {
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
    mocks.readFile.mockResolvedValue("任意正文内容")
    await expect(searchWiki(PP, "，，", { includeVector: false })).resolves.toEqual([])
  })

  it("batches reads when there are more than 16 files", async () => {
    const files: FileNode[] = []
    for (let i = 0; i < 17; i++) {
      files.push(mdFile(`${PP}/wiki/f${String(i).padStart(2, "0")}.md`, `f${String(i).padStart(2, "0")}.md`))
    }
    mocks.listDirectory.mockResolvedValue(files)
    mocks.readFile.mockImplementation(async (p: string) =>
      p.endsWith("f00.md") ? "needle 匹配" : "无关内容",
    )
    const results = await searchWiki(PP, "needle", { includeVector: false })
    expect(results).toHaveLength(1)
  })

  it("caps the phrase-occurrence bonus at 10", async () => {
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
    mocks.readFile.mockResolvedValue("needle ".repeat(12) + "其它")
    const [r] = await searchWiki(PP, "needle", { includeVector: false })
    expect(r?.score).toBeCloseTo(1 / 61)
  })

  it("builds snippets with leading/trailing ellipses around the query", async () => {
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
    mocks.readFile.mockResolvedValue(`${"x".repeat(120)} needle ${"y".repeat(120)}`)
    const [r] = await searchWiki(PP, "needle", { includeVector: false })
    expect(r?.snippet.startsWith("...")).toBe(true)
    expect(r?.snippet.endsWith("...")).toBe(true)
    expect(r?.snippet).toContain("needle")

    mocks.readFile.mockResolvedValue(`needle ${"y".repeat(50)}`)
    // G8: 同测试内第二次调用前清缓存 (缓存语义: TTL 内同路径返回缓存)
    invalidateWikiSearchCache()
    const [r2] = await searchWiki(PP, "needle", { includeVector: false })
    expect(r2?.snippet.startsWith("...")).toBe(false)
    expect(r2?.snippet.endsWith("...")).toBe(false)
  })

  it("returns a raw slice when the query is absent from content", async () => {
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/needle-guide.md`, "needle-guide.md")])
    mocks.readFile.mockResolvedValue("第一行\n第二行\n".repeat(60))
    const [r] = await searchWiki(PP, "needle", { includeVector: false })
    expect(r?.snippet.includes("\n")).toBe(false)
    expect(r?.snippet.length).toBeLessThanOrEqual(160)
  })

  it("respects topK", async () => {
    mocks.listDirectory.mockResolvedValue([
      mdFile(`${PP}/wiki/a.md`, "a.md"),
      mdFile(`${PP}/wiki/b.md`, "b.md"),
    ])
    mocks.readFile.mockResolvedValue("needle 内容")
    const results = await searchWiki(PP, "needle", { includeVector: false, topK: 1 })
    expect(results).toHaveLength(1)
  })
})

describe("searchWiki — vector materialization and RRF", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    defaultEmbeddingState(true, "model-x")
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockRejectedValue(new Error("missing"))
    mocks.searchByEmbedding.mockResolvedValue([])
    // G8 (39 号修复): 模块级 wiki 缓存跨测试隔离
    invalidateWikiSearchCache()
  })

  it("materializes vector-only pages by probing wiki subdirectories", async () => {
    mocks.searchByEmbedding.mockResolvedValue([
      { id: "foo", score: 0.9 },
      { id: "bar", score: 0.8 },
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/concepts/bar.md")) {
        return `# 酒吧概念\n\n![图](imgs/bar.png)\n内容包含 needle。`
      }
      throw new Error("missing")
    })

    const results = await searchWiki(PP, "needle")
    // bar materialized from concepts/ (entities probe failed first)
    const bar = results.find((r) => r.path.endsWith("/wiki/concepts/bar.md"))
    expect(bar).toBeDefined()
    expect(bar?.title).toBe("酒吧概念")
    expect(bar?.images).toEqual([{ url: "imgs/bar.png", alt: "图" }])
    expect(bar?.score).toBeCloseTo(1 / (60 + 2)) // vector rank 2 only
    // foo was NOT materialized because readFile failed in every directory
    expect(results.some((r) => r.path.includes("foo"))).toBe(false)
  })

  it("keeps token pages known to the vector list in place", async () => {
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/entities/foo.md`, "foo.md")])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("entities/foo.md")) return "# 已知实体 foo\n\nneedle 命中。"
      throw new Error("missing")
    })
    mocks.searchByEmbedding.mockResolvedValue([{ id: "foo", score: 0.9 }])
    const results = await searchWiki(PP, "needle")
    expect(results).toHaveLength(1)
    // RRF: token rank 1 + vector rank 1
    expect(results[0].score).toBeCloseTo(2 / 61)
  })

  it("breaks RRF ties alphabetically by path", async () => {
    mocks.listDirectory.mockResolvedValue([
      mdFile(`${PP}/wiki/a.md`, "a.md"),
      mdFile(`${PP}/wiki/zeta.md`, "zeta.md"),
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("a.md")) return "# 甲页\n\nneedle 内容。"
      return "needle 内容。"
    })
    mocks.searchByEmbedding.mockResolvedValue([
      { id: "zeta", score: 0.9 },
      { id: "a", score: 0.8 },
    ])
    const results = await searchWiki(PP, "needle")
    // both pages score 1/61 + 1/62 (token rank swaps with vector rank) → tie broken by path
    expect(results[0].score).toBeCloseTo(results[1].score)
    expect(results.map((r) => r.path)).toEqual([
      `${PP}/wiki/a.md`,
      `${PP}/wiki/zeta.md`,
    ])
  })

  it("sanitizes vector ids before building read paths", async () => {
    mocks.searchByEmbedding.mockResolvedValue([{ id: "../../evil", score: 0.9 }])
    mocks.sanitizeEntitySlug.mockImplementation((raw: string) => raw.replace(/[./]/g, ""))
    mocks.readFile.mockResolvedValue("# safe\n\n内容 needle。")
    const results = await searchWiki(PP, "needle")
    expect(results[0].path).toBe(`${PP}/wiki/entities/evil.md`)
  })

  it("skips vector search when embedding is disabled or model empty", async () => {
    defaultEmbeddingState(false)
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
    mocks.readFile.mockResolvedValue("needle 内容")
    await searchWiki(PP, "needle")
    expect(mocks.searchByEmbedding).not.toHaveBeenCalled()

    defaultEmbeddingState(true, "")
    await searchWiki(PP, "needle")
    expect(mocks.searchByEmbedding).not.toHaveBeenCalled()
  })

  it("skips vector search on options.includeVector=false", async () => {
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
    mocks.readFile.mockResolvedValue("needle 内容")
    await searchWiki(PP, "needle", { includeVector: false })
    expect(mocks.searchByEmbedding).not.toHaveBeenCalled()
  })

  it("skips vector search on options.offlineMode=true even when embedding enabled and global store online", async () => {
    defaultEmbeddingState(true, "text-embedding")
    invalidateWikiSearchCache()
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
    mocks.readFile.mockResolvedValue("needle 内容")
    const results = await searchWiki(PP, "needle", { offlineMode: true })
    expect(results).toHaveLength(1)
    expect(mocks.searchByEmbedding).not.toHaveBeenCalled()
  })

  it("falls back to token-only ranking when vector search throws", async () => {
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
    mocks.readFile.mockResolvedValue("needle 内容")
    mocks.searchByEmbedding.mockRejectedValue(new Error("embedding down"))
    const results = await searchWiki(PP, "needle")
    expect(results).toHaveLength(1)
    expect(results[0].score).toBeCloseTo(1 / 61)

    mocks.searchByEmbedding.mockRejectedValue("raw rejection")
    await searchWiki(PP, "needle")
  })

  it("returns an empty vector list gracefully", async () => {
    mocks.searchByEmbedding.mockResolvedValue([])
    const results = await searchWiki(PP, "needle")
    expect(results).toEqual([])
  })

  it.each([
    "entities/characters",
    "entities/items",
    "entities/locations",
    "entities/organizations",
    "entities/events",
    "chapters",
  ])("materializes vector-only pages from wiki/%s (K-2)", async (dir) => {
    const targetPath = `${PP}/wiki/${dir}/k2-hit.md`
    mocks.searchByEmbedding.mockResolvedValue([{ id: "k2-hit", score: 0.92 }])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p === targetPath) return `# 命中 ${dir}\n\n包含 needle 正文。`
      throw new Error("missing")
    })

    const results = await searchWiki(PP, "needle")
    expect(results).toHaveLength(1)
    expect(results[0]?.path).toBe(targetPath)
    expect(results[0]?.title).toBe(`命中 ${dir}`)
  })

  it("R3-M06: 复用 wikiFiles 映射命中 wiki 顶层页与 chapters 卷子目录（含纯数字别名 003 ↔ chapter-003）", async () => {
    mocks.listDirectory.mockResolvedValue([
      mdFile(`${PP}/wiki/lore.md`, "lore.md"),
      dirNode(`${PP}/wiki/chapters`, "chapters", [
        dirNode(`${PP}/wiki/chapters/vol-1`, "vol-1", [
          mdFile(`${PP}/wiki/chapters/vol-1/chapter-003.md`, "chapter-003.md"),
        ]),
      ]),
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p === `${PP}/wiki/lore.md`) return "# 世界观总纲\n\n此处不含搜索词。"
      if (p === `${PP}/wiki/chapters/vol-1/chapter-003.md`) return "# 第三章 卷子目录\n\n此处也不含搜索词。"
      throw new Error("missing")
    })
    mocks.searchByEmbedding.mockResolvedValue([
      { id: "lore", score: 0.95 },
      { id: "003", score: 0.91 },
    ])

    const results = await searchWiki(PP, "needle")
    expect(results.map((r) => r.path)).toEqual([
      `${PP}/wiki/lore.md`,
      `${PP}/wiki/chapters/vol-1/chapter-003.md`,
    ])
    expect(results[0]?.title).toBe("世界观总纲")
    expect(results[1]?.title).toBe("第三章 卷子目录")
  })

  it("R3-M06: 严格排除 .draft.md / -去AI味稿.md 草稿文件（token 与向量通道双过滤）", async () => {
    mocks.listDirectory.mockResolvedValue([
      dirNode(`${PP}/wiki/chapters`, "chapters", [
        mdFile(`${PP}/wiki/chapters/chapter-003.draft.md`, "chapter-003.draft.md"),
        mdFile(`${PP}/wiki/chapters/chapter-003-去AI味稿.md`, "chapter-003-去AI味稿.md"),
        mdFile(`${PP}/wiki/chapters/chapter-003.md`, "chapter-003.md"),
      ]),
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("chapter-003.draft.md")) return "# 草稿\n\nneedle 泄漏"
      if (p.endsWith("chapter-003-去AI味稿.md")) return "# 去AI稿\n\nneedle 泄漏"
      if (p.endsWith("chapter-003.md")) return "# 第三章正式\n\nneedle 正文"
      throw new Error("missing")
    })
    mocks.searchByEmbedding.mockResolvedValue([
      { id: "chapter-003.draft", score: 0.99 },
      { id: "chapter-003-去AI味稿", score: 0.98 },
      { id: "chapter-003", score: 0.9 },
    ])

    const results = await searchWiki(PP, "needle")
    expect(results).toHaveLength(1)
    expect(results[0]?.path).toBe(`${PP}/wiki/chapters/chapter-003.md`)
  })
})

describe("searchWiki — rerank", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    defaultEmbeddingState(false)
    mocks.listDirectory.mockResolvedValue([
      mdFile(`${PP}/wiki/a.md`, "a.md"),
      mdFile(`${PP}/wiki/b.md`, "b.md"),
    ])
    mocks.readFile.mockImplementation(async (p: string) =>
      p.endsWith("a.md") ? "# needle 标题\n\nneedle 内容" : "needle 内容",
    )
    // G8 (39 号修复): 模块级 wiki 缓存跨测试隔离
    invalidateWikiSearchCache()
    mocks.rerankCandidates.mockImplementation(async (_q, candidates) =>
      [...candidates].reverse(),
    )
  })

  it("skips rerank when disabled or when there is at most one candidate", async () => {
    const results = await searchWiki(PP, "needle", { includeVector: false, rerank: true, topK: 1 })
    expect(results).toHaveLength(1)
    expect(mocks.rerankCandidates).not.toHaveBeenCalled()

    await searchWiki(PP, "needle", { includeVector: false })
    expect(mocks.rerankCandidates).not.toHaveBeenCalled()
  })

  it("reranks with title_match vs wiki_search sources and a custom purpose", async () => {
    const results = await searchWiki(PP, "needle", {
      includeVector: false,
      rerank: true,
      rerankPurpose: "测试目的",
    })
    expect(mocks.rerankCandidates).toHaveBeenCalledTimes(1)
    const [query, candidates, opts] = mocks.rerankCandidates.mock.calls[0]
    expect(query).toBe("needle")
    expect(candidates[0].source).toBe("title_match")
    expect(candidates[1].source).toBe("wiki_search")
    expect(candidates[0].id).toBe(`${PP}/wiki/a.md`)
    expect(opts).toMatchObject({ topK: 20, purpose: "测试目的" })
    expect(results.map((r) => r.path)).toEqual([
      `${PP}/wiki/b.md`,
      `${PP}/wiki/a.md`,
    ])
  })

  it("falls back to the fused order when rerank fails", async () => {
    mocks.rerankCandidates.mockRejectedValue(new Error("rerank provider down"))
    const results = await searchWiki(PP, "needle", { includeVector: false, rerank: true })
    expect(results.map((r) => r.path)).toEqual([`${PP}/wiki/a.md`, `${PP}/wiki/b.md`])

    mocks.rerankCandidates.mockRejectedValue("plain string failure")
    const degradedEvents: Array<{ stage: string; reason: string }> = []
    const results2 = await searchWiki(PP, "needle", {
      includeVector: false,
      rerank: true,
      onDegraded: (info) => degradedEvents.push(info),
    })
    expect(results2).toHaveLength(2)
    expect(degradedEvents).toContainEqual({ stage: "rerank", reason: "plain string failure" })
  })

  it("forwards DI offlineMode / llmConfig / rerankConfig options to rerankCandidates", async () => {
    await searchWiki(PP, "needle", { includeVector: false, rerank: true, offlineMode: true })
    expect(mocks.rerankCandidates).toHaveBeenCalledWith(
      "needle",
      expect.any(Array),
      expect.objectContaining({ offlineMode: true }),
    )
  })

  it("#177.2: forwards captured queryEmbedding and candidate embeddings from searchByEmbedding to rerankCandidates and reports local_hybrid_semantic", async () => {
    defaultEmbeddingState(true, "text-embedding")
    invalidateWikiSearchCache()
    mocks.searchByEmbedding.mockImplementationOnce(async (_pp, _q, _cfg, _topK, opts) => {
      opts?.onQueryEmbedding?.([0.9, 0.1])
      return [
        { id: "a", score: 0.92, embedding: [0.85, 0.15] },
        { id: "b", score: 0.74, embedding: [0.2, 0.8] },
      ]
    })
    mocks.rerankCandidates.mockImplementationOnce(async (_q, candidates, opts) => {
      opts?.onResultMeta?.({
        provider: "local_hybrid_semantic",
        partial: false,
        scoredCount: candidates.length,
        degraded: false,
      })
      return [...candidates].reverse()
    })

    const rerankMetas: Array<{ provider: string; partial: boolean; scoredCount: number; degraded?: boolean }> = []
    const results = await searchWiki(PP, "needle", {
      rerank: true,
      onRerankMeta: (meta) => rerankMetas.push(meta),
    })

    expect(results).toHaveLength(2)
    expect(mocks.rerankCandidates).toHaveBeenCalledTimes(1)
    const [, passedCandidates, passedOpts] = mocks.rerankCandidates.mock.calls[0]
    expect(passedOpts.queryEmbedding).toEqual([0.9, 0.1])
    expect(passedCandidates.find((c: { id: string }) => c.id === `${PP}/wiki/a.md`)?.embedding).toEqual([0.85, 0.15])
    expect(passedCandidates.find((c: { id: string }) => c.id === `${PP}/wiki/b.md`)?.embedding).toEqual([0.2, 0.8])
    expect(rerankMetas).toEqual([
      {
        provider: "local_hybrid_semantic",
        partial: false,
        scoredCount: 2,
        degraded: false,
      },
    ])
  })
})

describe("searchWiki — 缓存命中与淘汰（残留行）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    defaultEmbeddingState(false)
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.searchByEmbedding.mockResolvedValue([])
    mocks.rerankCandidates.mockResolvedValue([])
    invalidateWikiSearchCache()
  })

  it("命中 wiki 树缓存与内容缓存时不再碰 fs", async () => {
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
    mocks.readFile.mockResolvedValue("needle 内容")
    const first = await searchWiki(PP, "needle", { includeVector: false })
    expect(first).toHaveLength(1)
    const second = await searchWiki(PP, "needle", { includeVector: false })
    expect(mocks.listDirectory).toHaveBeenCalledTimes(1)
    expect(mocks.readFile).toHaveBeenCalledTimes(1)
    expect(second).toEqual(first)
  })

  it("内容缓存满 2000 条时淘汰最旧条目（被淘汰文件下次重读）", async () => {
    const files: FileNode[] = []
    for (let i = 0; i < 2005; i++) {
      files.push(mdFile(`${PP}/wiki/f${i}.md`, `f${i}.md`))
    }
    mocks.listDirectory.mockResolvedValue(files)
    mocks.readFile.mockResolvedValue("无关内容")
    await searchWiki(PP, "needle", { includeVector: false })
    expect(mocks.readFile).toHaveBeenCalledTimes(2005)
    // f0.md 是最早缓存的 5 个之一，已被淘汰；改写其内容后重搜应重新读取并命中
    mocks.readFile.mockImplementation(async (p: string) =>
      p.endsWith("f0.md") ? "needle 命中" : "无关内容",
    )
    const results = await searchWiki(PP, "needle", { includeVector: false })
    expect(mocks.listDirectory).toHaveBeenCalledTimes(1)
    expect(results).toHaveLength(1)
    expect(results[0].path).toBe(`${PP}/wiki/f0.md`)
  }, 60000)
})

describe("searchWiki — 按项目失效缓存（残留行）", () => {
  const PP2 = "C:/other"

  beforeEach(() => {
    vi.clearAllMocks()
    defaultEmbeddingState(false)
    mocks.searchByEmbedding.mockResolvedValue([])
    mocks.rerankCandidates.mockResolvedValue([])
    invalidateWikiSearchCache()
    mocks.listDirectory.mockImplementation(async (dir: string) => {
      const pp = String(dir).replace(/\/wiki$/, "")
      return [mdFile(`${pp}/notes.md`, "notes.md")]
    })
    mocks.readFile.mockResolvedValue("needle 内容")
  })

  it("invalidateWikiSearchCache(pp) 只清该项目，他项目缓存保留", async () => {
    await searchWiki(PP, "needle", { includeVector: false })
    await searchWiki(PP2, "needle", { includeVector: false })
    expect(mocks.listDirectory).toHaveBeenCalledTimes(2)
    expect(mocks.readFile).toHaveBeenCalledTimes(2)

    invalidateWikiSearchCache(PP)

    await searchWiki(PP, "needle", { includeVector: false })
    expect(mocks.listDirectory).toHaveBeenCalledTimes(3)
    expect(mocks.readFile).toHaveBeenCalledTimes(3)

    // PP2 的树与内容缓存未被波及
    await searchWiki(PP2, "needle", { includeVector: false })
    expect(mocks.listDirectory).toHaveBeenCalledTimes(3)
    expect(mocks.readFile).toHaveBeenCalledTimes(3)
  })

  it("并发 searchWiki 复用同路径 in-flight 树枚举与读文件，不重复打 IPC", async () => {
    let releaseDir!: () => void
    let releaseFile!: () => void
    mocks.listDirectory.mockImplementation(
      () => new Promise((resolve) => {
        releaseDir = () => resolve([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
      }),
    )
    mocks.readFile.mockImplementation(
      () => new Promise((resolve) => {
        releaseFile = () => resolve("needle 并发内容")
      }),
    )

    const p1 = searchWiki(PP, "needle", { includeVector: false })
    const p2 = searchWiki(PP, "并发", { includeVector: false })
    const p3 = searchWiki(PP, "内容", { includeVector: false })

    await vi.waitFor(() => expect(mocks.listDirectory).toHaveBeenCalledTimes(1))
    releaseDir()
    await vi.waitFor(() => expect(mocks.readFile).toHaveBeenCalledTimes(1))
    releaseFile()

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1).toHaveLength(1)
    expect(r2).toHaveLength(1)
    expect(r3).toHaveLength(1)
    expect(mocks.listDirectory).toHaveBeenCalledTimes(1)
    expect(mocks.readFile).toHaveBeenCalledTimes(1)
  })

  it("in-flight 读取期间缓存被失效时，旧读取不回写污染缓存", async () => {
    let releaseOld!: () => void
    let callCount = 0
    mocks.listDirectory.mockResolvedValue([mdFile(`${PP}/wiki/notes.md`, "notes.md")])
    mocks.readFile.mockImplementation(() => {
      callCount += 1
      if (callCount === 1) {
        return new Promise((resolve) => {
          releaseOld = () => resolve("旧内容")
        })
      }
      return Promise.resolve("needle 新内容")
    })

    const inflight = searchWiki(PP, "needle", { includeVector: false })
    await vi.waitFor(() => expect(mocks.readFile).toHaveBeenCalledTimes(1))

    invalidateWikiSearchCache(PP)
    const fresh = await searchWiki(PP, "needle", { includeVector: false })
    expect(fresh).toHaveLength(1)

    releaseOld()
    await expect(inflight).resolves.toEqual([])
    const after = await searchWiki(PP, "needle", { includeVector: false })
    expect(after).toHaveLength(1)
    expect(mocks.readFile).toHaveBeenCalledTimes(2)
  })

  it("TC-011: readWikiFileCached 按 dataVersion 复用并在版本推进后失效", async () => {
    let version = 1
    mocks.wikiGetState.mockImplementation(() => ({
      dataVersion: version,
      embeddingConfig: { enabled: false, model: "text-embedding" },
    }))
    mocks.readFile
      .mockResolvedValueOnce("v1 正文")
      .mockResolvedValueOnce("v2 正文")

    const target = `${PP}/wiki/chapters/chapter-001.md`
    expect(await readWikiFileCached(target)).toBe("v1 正文")
    expect(await readWikiFileCached(target)).toBe("v1 正文")
    expect(mocks.readFile).toHaveBeenCalledTimes(1)

    version = 2
    expect(await readWikiFileCached(target)).toBe("v2 正文")
    expect(mocks.readFile).toHaveBeenCalledTimes(2)
  })

  it("TC-011: searchWiki scope=chapters 仅读取 wiki/chapters 跳过实体与大纲", async () => {
    mocks.listDirectory.mockResolvedValue([
      dirNode(`${PP}/wiki/chapters`, "chapters", [
        mdFile(`${PP}/wiki/chapters/chapter-001.md`, "chapter-001.md"),
      ]),
      dirNode(`${PP}/wiki/entities`, "entities", [
        mdFile(`${PP}/wiki/entities/hero.md`, "hero.md"),
      ]),
      dirNode(`${PP}/wiki/outlines`, "outlines", [
        mdFile(`${PP}/wiki/outlines/master.md`, "master.md"),
      ]),
    ])
    mocks.readFile.mockImplementation(async (p: string) => `玄铁剑出现在 ${p}`)

    const hits = await searchWiki(PP, "玄铁剑", { includeVector: false, scope: "chapters" })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.path).toBe(`${PP}/wiki/chapters/chapter-001.md`)
    expect(mocks.readFile).toHaveBeenCalledTimes(1)
    expect(mocks.readFile).toHaveBeenCalledWith(`${PP}/wiki/chapters/chapter-001.md`)
  })
})
