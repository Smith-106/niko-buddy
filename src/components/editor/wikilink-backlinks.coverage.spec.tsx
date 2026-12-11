// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useRef, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { FileNode } from "@/types/wiki"
import type { RetrievalGraph } from "@/lib/graph-relevance"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  buildRetrievalGraph: vi.fn<(projectPath: string, dataVersion: number) => Promise<RetrievalGraph>>(),
  warn: vi.fn(),
  computeSpy: vi.fn(),
  wikiState: {
    project: { id: "p1", name: "测试书", path: "/book" } as { id: string; name: string; path: string } | null,
    selectedFile: "/book/wiki/chapters/ch01.md" as string | null,
    fileTree: [] as FileNode[] | undefined,
    dataVersion: 1 as number | undefined,
    setSelectedFile: vi.fn() as ((path: string | null) => void) | undefined,
    setActiveView: vi.fn() as ((view: string) => void) | undefined,
  },
}))

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, unknown>) =>
        params ? `${key}:${JSON.stringify(params)}` : key,
    }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (path: string) => mocks.readFile(path),
  }
})

vi.mock("@/lib/graph-relevance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/graph-relevance")>()
  return {
    ...actual,
    buildRetrievalGraph: (projectPath: string, dataVersion: number) =>
      mocks.buildRetrievalGraph(projectPath, dataVersion),
  }
})

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: <T,>(selector: (state: typeof mocks.wikiState) => T) => selector(mocks.wikiState),
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mocks.warn(...args),
    },
  }
})

vi.mock("./wikilink-autocomplete", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./wikilink-autocomplete")>()
  return {
    ...actual,
    computeWikilinkPopoverPosition: (
      textarea: HTMLTextAreaElement,
      offset: number,
      popoverHeight?: number,
    ) => {
      mocks.computeSpy(textarea, offset)
      return actual.computeWikilinkPopoverPosition(textarea, offset, popoverHeight)
    },
  }
})

import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"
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
} from "@/lib/wikilink-index"
import { clearWikilinkMeasureCache } from "./wikilink-autocomplete"
import { useWritingWikilinkAutocomplete } from "./use-writing-wikilink-autocomplete"
import { BacklinksPanel } from "./backlinks-panel"

setupDomGlobals()

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeWikiTree(): FileNode[] {
  return [
    {
      name: "wiki",
      path: "/book/wiki",
      is_dir: true,
      children: [
        { name: "empty-dir", path: "/book/wiki/empty-dir", is_dir: true },
        { name: "index.md", path: "/book/wiki/index.md", is_dir: false },
        { name: "log.md", path: "/book/wiki/log.md", is_dir: false },
        { name: "notes.txt", path: "/book/wiki/notes.txt", is_dir: false },
        {
          name: "chapters",
          path: "/book/wiki/chapters",
          is_dir: true,
          children: [{ name: "ch01.md", path: "/book/wiki/chapters/ch01.md", is_dir: false }],
        },
        {
          name: "nested",
          path: "/book/wiki/nested",
          is_dir: true,
          children: [
            {
              name: "outlines",
              path: "/book/wiki/nested/outlines",
              is_dir: true,
              children: [{ name: "vol1.md", path: "/book/wiki/nested/outlines/vol1.md", is_dir: false }],
            },
            {
              name: "chapters",
              path: "/book/wiki/nested/chapters",
              is_dir: true,
              children: [{ name: "ch02.md", path: "/book/wiki/nested/chapters/ch02.md", is_dir: false }],
            },
          ],
        },
        {
          name: "outlines",
          path: "/book/wiki/outlines",
          is_dir: true,
          children: [{ name: "main-outline.md", path: "/book/wiki/outlines/main-outline.md", is_dir: false }],
        },
        {
          name: "characters",
          path: "/book/wiki/characters",
          is_dir: true,
          children: [
            { name: "character-lin_yan.md", path: "/book/wiki/characters/character-lin_yan.md", is_dir: false },
            { name: "character-.md", path: "/book/wiki/characters/character-.md", is_dir: false },
          ],
        },
        {
          name: "world",
          path: "/book/wiki/world",
          is_dir: true,
          children: [{ name: "world-realm.md", path: "/book/wiki/world/world-realm.md", is_dir: false }],
        },
        {
          name: "entities",
          path: "/book/wiki/entities",
          is_dir: true,
          children: [
            { name: "林青玄.md", path: "/book/wiki/entities/林青玄.md", is_dir: false },
            { name: "林寒霜.md", path: "/book/wiki/entities/林寒霜.md", is_dir: false },
          ],
        },
        {
          name: "concepts",
          path: "/book/wiki/concepts",
          is_dir: true,
          children: [{ name: "concept-dao.md", path: "/book/wiki/concepts/concept-dao.md", is_dir: false }],
        },
        {
          name: "misc",
          path: "/book/wiki/misc",
          is_dir: true,
          children: [
            { name: "character_guest.md", path: "/book/wiki/misc/character_guest.md", is_dir: false },
            { name: "setting-rules.md", path: "/book/wiki/misc/setting-rules.md", is_dir: false },
            { name: "random-note.md", path: "/book/wiki/misc/random-note.md", is_dir: false },
          ],
        },
      ],
    },
    {
      name: "outside",
      path: "/other/outside.md",
      is_dir: false,
    },
  ]
}

function makeGraphNode(
  id: string,
  title: string,
  type: string,
  path: string,
  outLinks: string[] = [],
  inLinks: string[] = [],
) {
  return {
    id,
    title,
    type,
    path,
    summary: "",
    tags: [],
    outLinks: new Set(outLinks),
    inLinks: new Set(inLinks),
  }
}

describe("wikilink-index coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearWikilinkPreviewCache()
  })

  it("extracts candidates across all categories, skips non-md/index/log/outside files, and humanizes slugs", () => {
    const candidates = extractWikilinkCandidates(makeWikiTree(), "/book/wiki///")
    const bySlug = new Map(candidates.map((c) => [c.slug, c]))

    expect(bySlug.has("index")).toBe(false)
    expect(bySlug.has("log")).toBe(false)
    expect(bySlug.has("outside")).toBe(false)
    expect(bySlug.get("ch01")?.category).toBe("chapter")
    expect(bySlug.get("ch02")?.category).toBe("chapter")
    expect(bySlug.get("main-outline")?.category).toBe("outline")
    expect(bySlug.get("vol1")?.category).toBe("outline")
    expect(bySlug.get("character-lin_yan")).toMatchObject({
      label: "lin yan",
      category: "character",
    })
    // Prefix-only slug falls back to original slug when stripped result is empty
    expect(bySlug.get("character-")?.label).toBe("character-")
    expect(bySlug.get("character_guest")?.category).toBe("character")
    expect(bySlug.get("world-realm")?.category).toBe("world")
    expect(bySlug.get("setting-rules")?.category).toBe("world")
    expect(bySlug.get("林青玄")?.category).toBe("entity")
    expect(bySlug.get("concept-dao")?.category).toBe("entity")
    expect(bySlug.get("random-note")?.category).toBe("other")
  })

  it("filters candidates by exact, prefix, substring, relative path, empty query, and tie-breaking", () => {
    const candidates = [
      { slug: "alpha", label: "Alpha", path: "/book/wiki/misc/alpha.md", relativePath: "misc/alpha.md", category: "other" as const },
      { slug: "alpha-beta", label: "Alpha Beta", path: "/book/wiki/misc/alpha-beta.md", relativePath: "misc/alpha-beta.md", category: "other" as const },
      { slug: "sub-alpha", label: "Sub Alpha", path: "/book/wiki/misc/sub-alpha.md", relativePath: "misc/sub-alpha.md", category: "other" as const },
      { slug: "dir-hit", label: "Dir Hit", path: "/book/wiki/alpha-folder/dir-hit.md", relativePath: "alpha-folder/dir-hit.md", category: "other" as const },
      { slug: "unrelated", label: "Unrelated", path: "/book/wiki/misc/unrelated.md", relativePath: "misc/unrelated.md", category: "other" as const },
      { slug: "alpha-a", label: "Alpha A", path: "/book/wiki/misc/alpha-a.md", relativePath: "misc/alpha-a.md", category: "other" as const },
    ]

    expect(filterWikilinkCandidates(candidates, "   ", 2)).toHaveLength(2)

    const ranked = filterWikilinkCandidates(candidates, "alpha", 10)
    expect(ranked.map((c) => c.slug)).toEqual([
      "alpha",       // exact (100)
      "alpha-a",     // prefix (75), sorted before alpha-beta
      "alpha-beta",  // prefix (75)
      "sub-alpha",   // includes (50)
      "dir-hit",     // relativePath includes (25)
    ])
  })

  it("detects active wikilink triggers and edge boundaries", () => {
    expect(detectActiveWikilinkTrigger("[[a", 1)).toBeNull()
    expect(detectActiveWikilinkTrigger("[[a", 10)).toBeNull()
    expect(detectActiveWikilinkTrigger("plain text", 5)).toBeNull()
    expect(detectActiveWikilinkTrigger("[[a]] tail", 10)).toBeNull()
    expect(detectActiveWikilinkTrigger("[[line1\nline2", 12)).toBeNull()
    expect(detectActiveWikilinkTrigger("[[nested[", 9)).toBeNull()
    expect(detectActiveWikilinkTrigger("前文 [[林", 6)).toEqual({
      start: 3,
      end: 6,
      query: "林",
    })
  })

  it("finds wikilink spans at offset and formats inserted wikilinks", () => {
    const text = "开头 [[first]] 中间 [[second|别名]] 结尾 [[   ]]"
    expect(findWikilinkAtOffset(text, -1)).toBeNull()
    expect(findWikilinkAtOffset(text, text.length + 1)).toBeNull()
    expect(findWikilinkAtOffset("no brackets here", 4)).toBeNull()
    expect(findWikilinkAtOffset(text, 0)).toBeNull()
    expect(findWikilinkAtOffset(text, 6)).toEqual({
      target: "first",
      alias: "",
      start: 3,
      end: 12,
    })
    expect(findWikilinkAtOffset(text, 20)).toEqual({
      target: "second",
      alias: "别名",
      start: 16,
      end: 29,
    })
    // Whitespace-only target returns null
    expect(findWikilinkAtOffset(text, text.length - 2)).toBeNull()

    expect(formatInsertedWikilink({ slug: "foo", label: "FOO" })).toBe("[[foo]]")
    expect(formatInsertedWikilink({ slug: "foo", label: "" })).toBe("[[foo]]")
    expect(formatInsertedWikilink({ slug: "character-lin", label: "lin" })).toBe("[[character-lin|lin]]")
  })

  it("extracts context snippets with bracket priority, plain fallback, ellipsis, and empty guards", () => {
    expect(extractContextSnippet("hello", ["   "])).toBeUndefined()
    expect(extractContextSnippet("no match here", ["missing"])).toBeUndefined()

    const shortPlain = "---\ntitle: t\n---\r\n林砚站在门前。"
    expect(extractContextSnippet(shortPlain, ["林砚"])).toBe("林砚站在门前。")

    const longBody = `${"前".repeat(50)}提到[[青石镇]]之后${"后".repeat(60)}`
    const snippet = extractContextSnippet(longBody, ["青石镇"])
    expect(snippet?.startsWith("…")).toBe(true)
    expect(snippet?.endsWith("…")).toBe(true)
    expect(snippet).toContain("[[青石镇]]")
  })

  it("loads backlinks covering missing args, path scan fallback, stem fallback, >12 inLinks cap, missing targets, and read errors", async () => {
    expect(await loadBacklinksForPage("", "/book/wiki/a.md", 1)).toEqual({
      currentId: null,
      outLinks: [],
      inLinks: [],
    })
    expect(await loadBacklinksForPage("/book", "", 1)).toEqual({
      currentId: null,
      outLinks: [],
      inLinks: [],
    })

    // Case 1: fileStem misses, exact path scan finds node; >12 incoming links + read failure + missing outLink + empty title fallback
    const nodes = new Map<string, ReturnType<typeof makeGraphNode>>()
    const inIds: string[] = []
    for (let i = 1; i <= 14; i += 1) {
      const id = `src-${i}`
      inIds.push(id)
      nodes.set(
        id,
        makeGraphNode(id, i === 2 ? "" : `源${i}`, "chapter", `/book/wiki/chapters/${id}.md`, ["custom-id"]),
      )
    }
    inIds.push("ghost-in")
    nodes.set(
      "custom-id",
      makeGraphNode(
        "custom-id",
        "主角",
        "character",
        "/book/wiki/entities/real-file.md",
        ["target-a", "target-no-title", "ghost-out"],
        inIds,
      ),
    )
    nodes.set("target-a", makeGraphNode("target-a", "青石镇", "location", "/book/wiki/world/target-a.md"))
    nodes.set("target-no-title", makeGraphNode("target-no-title", "", "entity", "/book/wiki/entities/target-no-title.md"))

    mocks.buildRetrievalGraph.mockResolvedValueOnce({ nodes, builtAt: 0 } as unknown as RetrievalGraph)
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("src-2.md")) throw new Error("disk error")
      return `内容引用了 [[custom-id]]。`
    })

    const res = await loadBacklinksForPage("/book", "/book/wiki/entities/real-file.md", 1)
    expect(res.currentId).toBe("custom-id")
    expect(res.outLinks).toEqual([
      { id: "target-a", title: "青石镇", type: "location", path: "/book/wiki/world/target-a.md" },
      { id: "target-no-title", title: "target-no-title", type: "entity", path: "/book/wiki/entities/target-no-title.md" },
    ])
    expect(res.inLinks).toHaveLength(14)
    expect(res.inLinks[0]?.snippet).toContain("[[custom-id]]")
    expect(res.inLinks[1]?.title).toBe("src-2")
    expect(res.inLinks[1]?.snippet).toBeUndefined()
    // 13th and 14th (index >= 12) skip snippet read
    expect(res.inLinks[12]?.snippet).toBeUndefined()
    expect(res.inLinks[13]?.snippet).toBeUndefined()
    expect(mocks.readFile).toHaveBeenCalledTimes(12)
    expect(mocks.warn).toHaveBeenCalledWith(
      "wikilink-index",
      "failed to read backlink snippet",
      expect.objectContaining({ error: "disk error" }),
    )

    // Case 2: fileStem exists in graph with different path -> stem fallback succeeds
    const stemNodes = new Map([
      ["same-stem", makeGraphNode("same-stem", "同干", "entity", "/book/wiki/other/same-stem.md")],
    ])
    mocks.buildRetrievalGraph.mockResolvedValueOnce({ nodes: stemNodes, builtAt: 0 } as unknown as RetrievalGraph)
    const stemRes = await loadBacklinksForPage("/book", "/book/wiki/entities/same-stem.md", 2)
    expect(stemRes.currentId).toBe("same-stem")

    // Case 3: node completely absent
    mocks.buildRetrievalGraph.mockResolvedValueOnce({ nodes: new Map(), builtAt: 0 } as unknown as RetrievalGraph)
    expect(await loadBacklinksForPage("/book", "/book/wiki/entities/missing.md", 3)).toEqual({
      currentId: null,
      outLinks: [],
      inLinks: [],
    })
  })

  it("loads hover previews with frontmatter/heading/fallback title, long summary truncation, LRU eviction, reset callback, and error handling", async () => {
    // 1. Frontmatter title + type + >4 tags + long body with code fence & wikilinks
    mocks.readFile.mockResolvedValueOnce(
      `---\ntitle: "剑修主角"\ntype: character\ntags: [主角, 剑修, "", 青石镇, 少年, 多余标签]\n---\n# Ignored Heading\n\`\`\`ts\nconst hidden = 1\n\`\`\`\n正文引用 [[slug-a|别名A]] 与 [[slug-b]]，${"长文本内容".repeat(50)}`,
    )
    const p1 = await loadPageHoverPreview("/book/wiki/p1.md", 1)
    expect(p1).not.toBeNull()
    expect(p1?.title).toBe("剑修主角")
    expect(p1?.type).toBe("character")
    expect(p1?.tags).toEqual(["主角", "剑修", "青石镇", "少年"])
    expect(p1?.summary).toContain("别名A")
    expect(p1?.summary).toContain("slug b")
    expect(p1?.summary.endsWith("…")).toBe(true)
    expect(p1?.summary.length).toBeLessThanOrEqual(179)

    // Cache hit
    expect(await loadPageHoverPreview("/book/wiki/p1.md", 1)).toEqual(p1)
    expect(mocks.readFile).toHaveBeenCalledTimes(1)

    // 2. Heading fallback & non-array tags
    mocks.readFile.mockResolvedValueOnce("---\ntags: not-array\n---\n# 标题回退\n短简介。")
    const p2 = await loadPageHoverPreview("/book/wiki/p2.md", 1)
    expect(p2).toMatchObject({ title: "标题回退", type: "", tags: [], summary: "短简介。" })

    // 3. Filename fallback when neither frontmatter title nor H1 exists
    mocks.readFile.mockResolvedValueOnce("纯正文没有标题。")
    const p3 = await loadPageHoverPreview("/book/wiki/fallback-name.md", 1)
    expect(p3?.title).toBe("fallback-name")

    // 4. Error returns null and logs warning
    mocks.readFile.mockRejectedValueOnce(new Error("enoent"))
    expect(await loadPageHoverPreview("/book/wiki/missing.md", 1)).toBeNull()
    expect(mocks.warn).toHaveBeenCalledWith(
      "wikilink-index",
      "failed to load hover preview",
      expect.objectContaining({ error: "enoent" }),
    )

    // 5. LRU eviction beyond MAX_PREVIEW_CACHE (48)
    mocks.readFile.mockResolvedValue("简短正文")
    for (let i = 0; i < 47; i += 1) {
      await loadPageHoverPreview(`/book/wiki/bulk-${i}.md`, 1)
    }
    // p1 was oldest and should now be evicted; reading it again calls readFile
    const callsBefore = mocks.readFile.mock.calls.length
    await loadPageHoverPreview("/book/wiki/p1.md", 1)
    expect(mocks.readFile.mock.calls.length).toBe(callsBefore + 1)

    // 6. Project reset callback clears cache
    runRegisteredProjectResetCallbacks()
    const callsAfterReset = mocks.readFile.mock.calls.length
    await loadPageHoverPreview("/book/wiki/p1.md", 1)
    expect(mocks.readFile.mock.calls.length).toBe(callsAfterReset + 1)
  })
})

describe("useWritingWikilinkAutocomplete coverage", () => {
  const originalResizeObserver = globalThis.ResizeObserver
  const originalRaf = globalThis.requestAnimationFrame
  const originalCancelRaf = globalThis.cancelAnimationFrame

  beforeEach(() => {
    vi.clearAllMocks()
    clearWikilinkMeasureCache()
    mocks.wikiState.project = { id: "p1", name: "测试书", path: "/book" }
    mocks.wikiState.selectedFile = "/book/wiki/chapters/ch01.md"
    mocks.wikiState.fileTree = makeWikiTree()
    mocks.wikiState.setSelectedFile = vi.fn()
    mocks.wikiState.setActiveView = vi.fn()
    document.body.innerHTML = ""
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
    globalThis.ResizeObserver = originalResizeObserver
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCancelRaf
  })

  it("handles keyboard navigation (ArrowDown/ArrowUp/Enter/Tab/Escape/IME/empty/other) and candidate insertion", () => {
    const setValue = vi.fn()
    const markDirty = vi.fn()
    const rebuild = vi.fn()
    const resize = vi.fn()
    const scheduledFns: Array<() => void> = []
    const scheduleRaf = vi.fn((_key: "enter", fn: () => void) => {
      scheduledFns.push(fn)
    })

    let hook!: ReturnType<typeof useWritingWikilinkAutocomplete>
    let textareaEl: HTMLTextAreaElement | null = null

    function Harness({ value }: { value: string }) {
      const textareaRef = useRef<HTMLTextAreaElement | null>(null)
      hook = useWritingWikilinkAutocomplete({
        value,
        heading: "第一章",
        textareaRef,
        setValue,
        markDirty,
        rebuild,
        scheduleRaf,
        resize,
      })
      return (
        <textarea
          ref={(node) => {
            textareaRef.current = node
            textareaEl = node
          }}
          value={value}
          onChange={() => {}}
        />
      )
    }

    const { rerender } = render(<Harness value="前文 [[林 后文" />)
    const el = textareaEl!

    const makeKeyEvent = (key: string, isComposing = false) =>
      ({
        key,
        preventDefault: vi.fn(),
        nativeEvent: { isComposing },
      }) as unknown as ReactKeyboardEvent<HTMLTextAreaElement>

    // No trigger -> returns false; insertCandidate no-ops
    expect(hook.handleKeyDown(makeKeyEvent("ArrowDown"))).toBe(false)
    hook.insertCandidate({
      slug: "林青玄",
      label: "林青玄",
      path: "/book/wiki/entities/林青玄.md",
      relativePath: "entities/林青玄.md",
      category: "entity",
    })
    expect(setValue).not.toHaveBeenCalled()

    // Open trigger at "前文 [[林" (index 6)
    act(() => {
      el.selectionStart = 6
      hook.syncFromTextarea("前文 [[林 后文", el)
    })
    expect(hook.isOpen).toBe(true)
    expect(hook.candidates).toHaveLength(2)
    expect(hook.activeIndex).toBe(0)

    // IME composing -> ignored
    expect(hook.handleKeyDown(makeKeyEvent("Enter", true))).toBe(false)
    // Unhandled key -> ignored
    expect(hook.handleKeyDown(makeKeyEvent("a"))).toBe(false)

    // ArrowDown / ArrowUp wrap around
    const downEvt = makeKeyEvent("ArrowDown")
    act(() => {
      expect(hook.handleKeyDown(downEvt)).toBe(true)
    })
    expect(downEvt.preventDefault).toHaveBeenCalled()
    expect(hook.activeIndex).toBe(1)

    const upEvt = makeKeyEvent("ArrowUp")
    act(() => {
      expect(hook.handleKeyDown(upEvt)).toBe(true)
    })
    expect(upEvt.preventDefault).toHaveBeenCalled()
    expect(hook.activeIndex).toBe(0)

    // Escape dismisses
    const escEvt = makeKeyEvent("Escape")
    act(() => {
      expect(hook.handleKeyDown(escEvt)).toBe(true)
    })
    expect(escEvt.preventDefault).toHaveBeenCalled()
    expect(hook.isOpen).toBe(false)

    // Empty candidate list -> non-Escape returns false
    rerender(<Harness value="前文 [[不存在的词" />)
    act(() => {
      el.selectionStart = el.value.length
      hook.syncFromTextarea(el.value, el)
    })
    expect(hook.isOpen).toBe(true)
    expect(hook.candidates).toHaveLength(0)
    expect(hook.handleKeyDown(makeKeyEvent("ArrowDown"))).toBe(false)

    // Tab inserts selected candidate and invokes scheduleRaf callback (focus + setSelectionRange + resize)
    rerender(<Harness value="前文 [[林 后文" />)
    act(() => {
      el.selectionStart = 6
      hook.syncFromTextarea("前文 [[林 后文", el)
    })
    const focusSpy = vi.spyOn(el, "focus")
    const rangeSpy = vi.spyOn(el, "setSelectionRange")
    const tabEvt = makeKeyEvent("Tab")
    act(() => {
      expect(hook.handleKeyDown(tabEvt)).toBe(true)
    })
    expect(tabEvt.preventDefault).toHaveBeenCalled()
    expect(setValue).toHaveBeenCalledWith("前文 [[林寒霜]] 后文")
    expect(markDirty).toHaveBeenCalledTimes(1)
    expect(rebuild).toHaveBeenCalledWith("第一章", "前文 [[林寒霜]] 后文")
    expect(scheduledFns).toHaveLength(1)
    scheduledFns[0]!()
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(rangeSpy).toHaveBeenCalledWith(10, 10)
    expect(resize).toHaveBeenCalledTimes(1)

    // Enter also inserts; also test syncFromTextarea with null el and no-trigger text
    act(() => {
      el.selectionStart = 6
      hook.syncFromTextarea("前文 [[林 后文", el)
    })
    const enterEvt = makeKeyEvent("Enter")
    act(() => {
      expect(hook.handleKeyDown(enterEvt)).toBe(true)
    })
    expect(enterEvt.preventDefault).toHaveBeenCalled()

    act(() => {
      hook.syncFromTextarea("普通文本", el)
      hook.syncFromTextarea("[[林", null)
    })
    expect(hook.isOpen).toBe(false)
  })

  it("handles Ctrl/Cmd+Click navigation and early-return guards", () => {
    let hook!: ReturnType<typeof useWritingWikilinkAutocomplete>
    let textareaEl: HTMLTextAreaElement | null = null
    let attachTextarea = true

    function Harness({ value }: { value: string }) {
      const textareaRef = useRef<HTMLTextAreaElement | null>(null)
      hook = useWritingWikilinkAutocomplete({
        value,
        heading: "",
        textareaRef,
        setValue: vi.fn(),
        markDirty: vi.fn(),
        rebuild: vi.fn(),
        scheduleRaf: vi.fn(),
        resize: vi.fn(),
      })
      return attachTextarea ? (
        <textarea
          ref={(node) => {
            textareaRef.current = node
            textareaEl = node
          }}
          value={value}
          onChange={() => {}}
        />
      ) : null
    }

    const { rerender } = render(<Harness value="前文 [[林青玄|主角]] 与 [[未知页]] 结尾" />)
    const el = textareaEl!

    const makeMouseEvent = (opts: { ctrlKey?: boolean; metaKey?: boolean }) =>
      ({
        ctrlKey: Boolean(opts.ctrlKey),
        metaKey: Boolean(opts.metaKey),
        preventDefault: vi.fn(),
      }) as unknown as ReactMouseEvent<HTMLTextAreaElement>

    // Without ctrl/meta -> no-op
    el.selectionStart = 6
    hook.handleCtrlClick(makeMouseEvent({}))
    expect(mocks.wikiState.setSelectedFile).not.toHaveBeenCalled()

    // Offset not inside any wikilink -> no-op
    el.selectionStart = 0
    hook.handleCtrlClick(makeMouseEvent({ ctrlKey: true }))
    expect(mocks.wikiState.setSelectedFile).not.toHaveBeenCalled()

    // Unresolvable wikilink target -> no-op
    el.selectionStart = 20
    hook.handleCtrlClick(makeMouseEvent({ ctrlKey: true }))
    expect(mocks.wikiState.setSelectedFile).not.toHaveBeenCalled()

    // Resolvable target with metaKey -> navigates to wiki page
    el.selectionStart = 6
    const metaClick = makeMouseEvent({ metaKey: true })
    act(() => {
      hook.handleCtrlClick(metaClick)
    })
    expect(metaClick.preventDefault).toHaveBeenCalled()
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith("/book/wiki/entities/林青玄.md")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")

    // Missing textarea element -> no-op
    attachTextarea = false
    rerender(<Harness value="前文 [[林青玄]]" />)
    hook.handleCtrlClick(makeMouseEvent({ ctrlKey: true }))
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledTimes(1)

    // Missing project (no wikiRoot) -> syncFromTextarea dismisses, candidates empty
    mocks.wikiState.project = null
    mocks.wikiState.fileTree = undefined
    rerender(<Harness value="[[林" />)
    expect(hook.candidates).toEqual([])
  })

  it("handles ancestor scroll, ResizeObserver changes, missing ResizeObserver, and setTimeout coalescer fallback", () => {
    vi.useFakeTimers()

    // Install controllable ResizeObserver
    let observerCallback: ResizeObserverCallback | null = null
    const disconnectSpy = vi.fn()
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb
      }
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = disconnectSpy
    } as unknown as typeof ResizeObserver

    // Force setTimeout fallback in createRafCoalescer
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: undefined,
    })
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      writable: true,
      value: undefined,
    })

    let hook!: ReturnType<typeof useWritingWikilinkAutocomplete>
    let textareaEl: HTMLTextAreaElement | null = null

    function Harness({ filePath }: { filePath?: string | null }) {
      const textareaRef = useRef<HTMLTextAreaElement | null>(null)
      hook = useWritingWikilinkAutocomplete({
        value: "[[林",
        heading: "",
        filePath,
        textareaRef,
        setValue: vi.fn(),
        markDirty: vi.fn(),
        rebuild: vi.fn(),
        scheduleRaf: vi.fn(),
        resize: vi.fn(),
      })
      return (
        <div data-testid="scroll-ancestor">
          <textarea
            ref={(node) => {
              textareaRef.current = node
              textareaEl = node
            }}
            defaultValue="[[林"
          />
          <div data-testid="scroll-sibling" />
        </div>
      )
    }

    const { rerender, unmount } = render(<Harness filePath="/book/wiki/chapters/ch01.md" />)
    const el = textareaEl!
    const ancestor = screen.getByTestId("scroll-ancestor")
    const sibling = screen.getByTestId("scroll-sibling")

    act(() => {
      el.selectionStart = 3
      hook.syncFromTextarea("[[林", el)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(1)

    // Scroll on unrelated sibling should NOT schedule reposition
    act(() => {
      fireEvent.scroll(sibling)
      vi.advanceTimersByTime(32)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(1)

    // Scroll on ancestor containing textarea schedules reposition via setTimeout fallback
    act(() => {
      fireEvent.scroll(ancestor)
      // Duplicate call before timer fires is coalesced
      fireEvent.scroll(document)
      vi.advanceTimersByTime(16)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(2)

    // ResizeObserver: first callback initializes; same dimensions ignored; changed dimensions triggers reposition
    expect(observerCallback).not.toBeNull()
    act(() => {
      observerCallback!([{ contentRect: { width: 300, height: 120 } } as ResizeObserverEntry], {} as ResizeObserver)
      vi.advanceTimersByTime(20)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(2)

    act(() => {
      observerCallback!([{ contentRect: { width: 300, height: 120 } } as ResizeObserverEntry], {} as ResizeObserver)
      vi.advanceTimersByTime(20)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(2)

    act(() => {
      observerCallback!([{ contentRect: { width: 420, height: 160 } } as ResizeObserverEntry], {} as ResizeObserver)
      vi.advanceTimersByTime(20)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(3)

    // Cancel pending setTimeout via dismiss before timer fires
    act(() => {
      fireEvent.scroll(el)
      hook.dismiss()
      vi.advanceTimersByTime(32)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(3)
    expect(disconnectSpy).toHaveBeenCalled()

    // Test without ResizeObserver defined & filePath change reset
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      writable: true,
      value: undefined,
    })
    act(() => {
      el.selectionStart = 3
      hook.syncFromTextarea("[[林", el)
    })
    expect(hook.isOpen).toBe(true)
    rerender(<Harness filePath="/book/wiki/chapters/ch02.md" />)
    expect(hook.isOpen).toBe(false)

    unmount()
  })

  it("uses native requestAnimationFrame and cancelAnimationFrame on window resize and dismiss", () => {
    const rafQueue = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.fn((id: number) => {
      rafQueue.delete(id)
    })
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: rafSpy,
    })
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      writable: true,
      value: cancelRafSpy,
    })

    let hook!: ReturnType<typeof useWritingWikilinkAutocomplete>
    let textareaEl: HTMLTextAreaElement | null = null

    function Harness() {
      const textareaRef = useRef<HTMLTextAreaElement | null>(null)
      hook = useWritingWikilinkAutocomplete({
        value: "[[林",
        heading: "",
        filePath: "/book/wiki/chapters/ch01.md",
        textareaRef,
        setValue: vi.fn(),
        markDirty: vi.fn(),
        rebuild: vi.fn(),
        scheduleRaf: vi.fn(),
        resize: vi.fn(),
      })
      return (
        <textarea
          ref={(node) => {
            textareaRef.current = node
            textareaEl = node
          }}
          defaultValue="[[林"
        />
      )
    }

    const { unmount } = render(<Harness />)
    const el = textareaEl!

    act(() => {
      el.selectionStart = 3
      hook.syncFromTextarea("[[林", el)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(1)

    // Window resize schedules rAF; duplicate resize coalesces; executing rAF repositions popover
    act(() => {
      fireEvent(window, new Event("resize"))
      fireEvent(window, new Event("resize"))
    })
    expect(rafSpy).toHaveBeenCalledTimes(1)
    const [[firstId, firstCb]] = [...rafQueue.entries()]
    rafQueue.delete(firstId)
    act(() => {
      firstCb(16)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(2)

    // Window resize followed by dismiss cancels pending rAF via cancelAnimationFrame
    act(() => {
      fireEvent(window, new Event("resize"))
      hook.dismiss()
    })
    expect(cancelRafSpy).toHaveBeenCalledTimes(1)
    expect(rafQueue.size).toBe(0)

    unmount()
  })
})

describe("BacklinksPanel coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.wikiState.dataVersion = 1
    mocks.wikiState.setSelectedFile = vi.fn()
    mocks.wikiState.setActiveView = vi.fn()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("handles missing project/filePath in inline (returns null) and drawer (shows prompt) variants", () => {
    const { container, rerender } = render(
      <BacklinksPanel projectPath="" filePath={null} variant="inline" />,
    )
    expect(container.firstChild).toBeNull()

    rerender(<BacklinksPanel projectPath="/book" filePath={null} variant="drawer" />)
    expect(screen.getByTestId("backlinks-panel-drawer")).toHaveTextContent(
      "editor.wikilink.selectPageFirst",
    )
  })

  it("supports inline expand/collapse, renders incoming/outgoing links, and dispatches navigation via onNavigate or store", async () => {
    const graphNodes = new Map([
      [
        "ch01",
        makeGraphNode("ch01", "第一章", "chapter", "/book/wiki/chapters/ch01.md", ["林青玄"]),
      ],
      [
        "ch02",
        makeGraphNode("ch02", "第二章", "chapter", "/book/wiki/chapters/ch02.md", ["林青玄"]),
      ],
      [
        "林青玄",
        makeGraphNode("林青玄", "林青玄", "character", "/book/wiki/entities/林青玄.md", ["青石镇"], ["ch01", "ch02"]),
      ],
      [
        "青石镇",
        makeGraphNode("青石镇", "青石镇", "location", "/book/wiki/world/青石镇.md"),
      ],
    ])
    mocks.buildRetrievalGraph.mockResolvedValue({ nodes: graphNodes, builtAt: 0 } as unknown as RetrievalGraph)
    mocks.readFile.mockImplementation(async (path: string) =>
      path.endsWith("ch01.md") ? "正文提及 [[林青玄]] 拔剑。" : "不含关键词",
    )

    const onNavigate = vi.fn()
    const { rerender } = render(
      <BacklinksPanel
        projectPath="/book"
        filePath="/book/wiki/entities/林青玄.md"
        variant="inline"
        onNavigate={onNavigate}
      />,
    )

    // Collapsed by default: no graph fetch yet, shows expandHint
    expect(screen.getByTestId("backlinks-panel-inline")).toBeInTheDocument()
    expect(screen.getByText("editor.wikilink.expandHint")).toBeInTheDocument()
    expect(mocks.buildRetrievalGraph).not.toHaveBeenCalled()

    // Expand
    fireEvent.click(screen.getByTestId("backlinks-panel-toggle"))
    await waitFor(() => {
      expect(screen.getByTestId("backlinks-incoming-section")).toBeInTheDocument()
      expect(screen.getByTestId("backlinks-outgoing-section")).toBeInTheDocument()
    })
    expect(screen.getByText(/正文提及 \[\[林青玄\]\]/)).toBeInTheDocument()

    // Click incoming item -> calls custom onNavigate
    fireEvent.click(screen.getByTestId("backlink-in-ch01"))
    expect(onNavigate).toHaveBeenCalledWith("/book/wiki/chapters/ch01.md")

    // Rerender without onNavigate -> falls back to store setSelectedFile + setActiveView
    rerender(
      <BacklinksPanel
        projectPath="/book"
        filePath="/book/wiki/entities/林青玄.md"
        variant="inline"
      />,
    )
    fireEvent.click(screen.getByTestId("backlink-out-青石镇"))
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith("/book/wiki/world/青石镇.md")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")

    // Collapse preserves count summary for same target
    fireEvent.click(screen.getByTestId("backlinks-panel-toggle"))
    expect(screen.queryByTestId("backlinks-incoming-section")).not.toBeInTheDocument()
    expect(screen.getByText(/countSummary/)).toBeInTheDocument()

    // Switching filePath while collapsed clears cached result back to expandHint
    rerender(
      <BacklinksPanel
        projectPath="/book"
        filePath="/book/wiki/world/青石镇.md"
        variant="inline"
      />,
    )
    expect(screen.getByText("editor.wikilink.expandHint")).toBeInTheDocument()
  })

  it("debounces same-target dataVersion refreshes, handles empty/error states, and cancels cleanly on unmount", async () => {
    vi.useFakeTimers()
    const firstReq = deferred<RetrievalGraph>()
    mocks.buildRetrievalGraph.mockReturnValueOnce(firstReq.promise)

    const { rerender, unmount } = render(
      <BacklinksPanel
        projectPath="/book"
        filePath="/book/wiki/entities/林青玄.md"
        variant="drawer"
      />,
    )

    expect(screen.getByTestId("backlinks-panel-drawer")).toBeInTheDocument()
    expect(screen.getByText("common.loading")).toBeInTheDocument()

    // Resolve with empty graph -> backlinks-empty
    await act(async () => {
      firstReq.resolve({ nodes: new Map(), builtAt: 0 } as unknown as RetrievalGraph)
      await firstReq.promise
    })
    expect(screen.getByTestId("backlinks-empty")).toBeInTheDocument()
    expect(mocks.buildRetrievalGraph).toHaveBeenCalledTimes(1)

    // Same target dataVersion bump -> debounced by 300ms; fails and logs warning
    mocks.buildRetrievalGraph.mockRejectedValueOnce(new Error("graph failed"))
    mocks.wikiState.dataVersion = 2
    rerender(
      <BacklinksPanel
        projectPath="/book"
        filePath="/book/wiki/entities/林青玄.md"
        variant="drawer"
      />,
    )
    expect(mocks.buildRetrievalGraph).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    expect(mocks.buildRetrievalGraph).toHaveBeenCalledTimes(2)
    expect(mocks.warn).toHaveBeenCalledWith(
      "BacklinksPanel",
      "failed to load backlinks",
      expect.objectContaining({ error: "graph failed" }),
    )
    expect(screen.getByTestId("backlinks-empty")).toBeInTheDocument()

    // Trigger another debounced refresh and unmount before 300ms -> timer cleared, no extra call
    mocks.wikiState.dataVersion = 3
    rerender(
      <BacklinksPanel
        projectPath="/book"
        filePath="/book/wiki/entities/林青玄.md"
        variant="drawer"
      />,
    )
    unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(mocks.buildRetrievalGraph).toHaveBeenCalledTimes(2)
  })
})
