// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<(_path: string) => Promise<string>>(),
}))

const graphMocks = vi.hoisted(() => ({
  buildRetrievalGraph: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: fsMocks.readFile }
})

vi.mock("@/lib/graph-relevance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/graph-relevance")>()
  return { ...actual, buildRetrievalGraph: graphMocks.buildRetrievalGraph }
})

import { runRegisteredProjectResetCallbacks } from "./project-reset-registry"
import {
  clearWikilinkPreviewCache,
  detectActiveWikilinkTrigger,
  extractContextSnippet,
  extractWikilinkCandidates,
  filterWikilinkCandidates,
  findWikilinkAtOffset,
  formatInsertedWikilink,
  loadBacklinksForPage,
  loadPageHoverPreview,
} from "./wikilink-index"

const sampleTree: FileNode[] = [
  {
    name: "wiki",
    path: "/book/wiki",
    is_dir: true,
    children: [
      {
        name: "chapters",
        path: "/book/wiki/chapters",
        is_dir: true,
        children: [{ name: "ch01.md", path: "/book/wiki/chapters/ch01.md", is_dir: false }],
      },
      {
        name: "entities",
        path: "/book/wiki/entities",
        is_dir: true,
        children: [
          { name: "林砚.md", path: "/book/wiki/entities/林砚.md", is_dir: false },
          { name: "青石镇.md", path: "/book/wiki/entities/青石镇.md", is_dir: false },
        ],
      },
      { name: "ignored.txt", path: "/book/wiki/ignored.txt", is_dir: false },
    ],
  },
]

describe("wikilink-index", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearWikilinkPreviewCache()
  })

  it("extracts and filters markdown wikilink candidates cleanly", () => {
    const candidates = extractWikilinkCandidates(sampleTree, "/book/wiki")
    expect(candidates).toHaveLength(3)
    expect(candidates.map((c) => c.slug)).toContain("林砚")
    expect(candidates.find((c) => c.slug === "林砚")?.category).toBe("entity")
    expect(candidates.find((c) => c.slug === "ch01")?.category).toBe("chapter")

    const filtered = filterWikilinkCandidates(candidates, "林")
    expect(filtered[0]?.slug).toBe("林砚")
  })

  it("detects active [[ trigger and handles closed / newline boundaries", () => {
    const active = detectActiveWikilinkTrigger("他在[[林", 5)
    expect(active).toEqual({
      start: 2,
      end: 5,
      query: "林",
    })

    expect(detectActiveWikilinkTrigger("已在[[林砚]]之后", 10)).toBeNull()
    expect(detectActiveWikilinkTrigger("换行\n[[未完\n另一行", 11)).toBeNull()
  })

  it("finds wikilink span under caret and formats insertion cleanly", () => {
    const text = "前面 [[林砚|主角]] 后面"
    expect(findWikilinkAtOffset(text, 6)).toEqual({
      target: "林砚",
      alias: "主角",
      start: 3,
      end: 12,
    })
    expect(findWikilinkAtOffset(text, 0)).toBeNull()

    expect(formatInsertedWikilink({ slug: "青石镇", label: "青石镇" })).toBe("[[青石镇]]")
    expect(formatInsertedWikilink({ slug: "character-linyan", label: "linyan" })).toBe("[[character-linyan|linyan]]")
  })

  it("extracts contextual snippet around link occurrences", () => {
    const content = "# 标题\n\n夜雨落满石阶，林砚在[[青石镇]]外驻足良久，回望远处灯火。"
    const snippet = extractContextSnippet(content, ["青石镇"])
    expect(snippet).toContain("[[青石镇]]")
    expect(snippet).toContain("驻足良久")
  })

  it("loads incoming backlinks with snippets and outgoing targets", async () => {
    graphMocks.buildRetrievalGraph.mockResolvedValue({
      nodes: new Map([
        [
          "ch01",
          {
            id: "ch01",
            title: "第一章",
            type: "chapter",
            path: "/book/wiki/chapters/ch01.md",
            outLinks: new Set(["林砚"]),
            inLinks: new Set(),
          },
        ],
        [
          "林砚",
          {
            id: "林砚",
            title: "林砚",
            type: "entity",
            path: "/book/wiki/entities/林砚.md",
            outLinks: new Set(["青石镇"]),
            inLinks: new Set(["ch01"]),
          },
        ],
        [
          "青石镇",
          {
            id: "青石镇",
            title: "青石镇",
            type: "location",
            path: "/book/wiki/entities/青石镇.md",
            outLinks: new Set(),
            inLinks: new Set(["林砚"]),
          },
        ],
      ]),
    })
    fsMocks.readFile.mockResolvedValue("夜色中，[[林砚]]拔剑指向远处。")

    const res = await loadBacklinksForPage("/book", "/book/wiki/entities/林砚.md", 1)
    expect(res.currentId).toBe("林砚")
    expect(res.inLinks).toHaveLength(1)
    expect(res.inLinks[0]?.title).toBe("第一章")
    expect(res.inLinks[0]?.snippet).toContain("[[林砚]]")
    expect(res.outLinks).toHaveLength(1)
    expect(res.outLinks[0]?.title).toBe("青石镇")
  })

  it("loads and caches page hover preview stripping frontmatter", async () => {
    fsMocks.readFile.mockResolvedValueOnce("---\ntags: [主角]\n---\n# 林砚\n\n出身青石镇的剑修少年。")
    const first = await loadPageHoverPreview("/book/wiki/entities/林砚.md", 1)
    expect(first?.title).toBe("林砚")
    expect(first?.summary).toContain("出身青石镇的剑修少年")
    expect(first?.tags).toEqual(["主角"])

    const second = await loadPageHoverPreview("/book/wiki/entities/林砚.md", 1)
    expect(second).toEqual(first)
    expect(fsMocks.readFile).toHaveBeenCalledTimes(1)

    // REV-038: 切项目同步重置回调必须清空悬浮预览缓存，避免跨项目残留
    runRegisteredProjectResetCallbacks()
    fsMocks.readFile.mockResolvedValueOnce("---\ntags: [新书]\n---\n# 林砚\n\n新项目设定。")
    const afterReset = await loadPageHoverPreview("/book/wiki/entities/林砚.md", 1)
    expect(fsMocks.readFile).toHaveBeenCalledTimes(2)
    expect(afterReset?.summary).toContain("新项目设定")
  })
})
