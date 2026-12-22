// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useState, type ComponentProps } from "react"
import { cleanup } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  act,
  fireEvent,
  render,
  screen,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import type { ChapterSelectionAction } from "@/lib/chapter-selection"
import { formatChapterWriting } from "@/lib/chapter-formatting"
import type { FileNode } from "@/types/wiki"
import type { PendingEditorHighlight } from "@/stores/wiki-store"
import type { WikilinkCandidate } from "@/lib/wikilink-index"
import {
  clearAllEditorUnsaved,
  hasRegisteredUnsavedEdits,
} from "@/components/layout/use-unsaved-close-guard"

interface MockListenerManager {
  markdownUpdated: ReturnType<typeof vi.fn>
  mounted?: ReturnType<typeof vi.fn>
  blur?: ReturnType<typeof vi.fn>
}

interface MockMilkdownEditor {
  status?: string
  make: ReturnType<typeof vi.fn>
  config: ReturnType<typeof vi.fn>
  use: ReturnType<typeof vi.fn>
  action?: ReturnType<typeof vi.fn>
}

interface MockWikiStoreState {
  project: { id: string; name: string; path: string } | null
  fileTree: FileNode[] | null
  selectedFile: string | null
  focusMode: boolean
  dataVersion: number | undefined
  setSelectedFile: ReturnType<typeof vi.fn>
  setFileTree: ReturnType<typeof vi.fn> | undefined
  bumpDataVersion: ReturnType<typeof vi.fn> | undefined
  setActiveView: ReturnType<typeof vi.fn> | undefined
}

const mocks = vi.hoisted(() => {
  const storeState: MockWikiStoreState = {
    project: null,
    fileTree: [],
    selectedFile: null,
    focusMode: false,
    dataVersion: 0,
    setSelectedFile: vi.fn((path: string | null) => {
      storeState.selectedFile = path
    }),
    setFileTree: vi.fn((tree: FileNode[]) => {
      storeState.fileTree = tree
    }),
    bumpDataVersion: vi.fn(() => {
      storeState.dataVersion = (storeState.dataVersion ?? 0) + 1
    }),
    setActiveView: vi.fn(),
  }

  let markdownUpdatedCb: ((ctx: unknown, markdown: string) => void) | null = null
  let mountedCb: ((ctx: unknown) => void) | null = null
  let blurCb: ((ctx: unknown) => void) | null = null

  const listenerManager: MockListenerManager = {
    markdownUpdated: vi.fn((cb: (ctx: unknown, markdown: string) => void) => {
      markdownUpdatedCb = cb
    }),
    mounted: vi.fn((cb: (ctx: unknown) => void) => {
      mountedCb = cb
    }),
    blur: vi.fn((cb: (ctx: unknown) => void) => {
      blurCb = cb
    }),
  }

  const mockCtx = {
    set: vi.fn(),
    get: vi.fn(() => listenerManager),
  }

  const editorAction = vi.fn((fn: unknown) => {
    if (typeof fn === "function") {
      return (fn as (ctx: unknown) => unknown)(mockCtx)
    }
    return undefined
  })

  const editor: MockMilkdownEditor = {
    status: "Created",
    make: vi.fn(() => editor),
    config: vi.fn((cb: unknown) => {
      if (typeof cb === "function") {
        ;(cb as (ctx: unknown) => void)(mockCtx)
      }
      return editor
    }),
    use: vi.fn(() => editor),
    action: editorAction,
  }

  const replaceAllAction = vi.fn((markdown: string, flush?: boolean) => ({
    type: "replaceAll",
    markdown,
    flush,
  }))

  const getMarkdownImpl = vi.fn(() => (_ctx: unknown): unknown => "serialized-markdown")

  const editorHandleState: {
    loading: boolean
    get: (() => MockMilkdownEditor | undefined) | undefined
    returnUndefinedHandle: boolean
  } = {
    loading: false,
    get: () => editor,
    returnUndefinedHandle: false,
  }

  return {
    storeState,
    listenerManager,
    mockCtx,
    editor,
    editorAction,
    replaceAllAction,
    getMarkdownImpl,
    getMarkdownExport: getMarkdownImpl as unknown,
    editorHandleState,
    getMarkdownUpdatedCb: () => markdownUpdatedCb,
    getMountedCb: () => mountedCb,
    getBlurCb: () => blurCb,
    resetMilkdownCbs: () => {
      markdownUpdatedCb = null
      mountedCb = null
      blurCb = null
    },
    loadPageHoverPreview: vi.fn(async (_path: string, _version: number) => ({
      title: "目标页面",
      type: "entity",
      tags: ["人物"],
      summary: "这是预加载的词条摘要。",
      path: "/p/wiki/目标页面.md",
    })),
    loadBacklinksForPage: vi.fn(async () => ({
      currentId: "page-1",
      outLinks: [],
      inLinks: [],
    })),
    resolveMarkdownImageSrc: vi.fn((src: string, _projectPath: string | null) => `resolved:${src}`),
    openExternalUrl: vi.fn(async (_url: string) => {}),
    fileExists: vi.fn(async (_path: string) => false),
    createDirectory: vi.fn(async (_dir: string) => {}),
    writeFileAtomic: vi.fn(async (_path: string, _content: string) => {}),
    listDirectory: vi.fn(async (_path: string): Promise<FileNode[]> => []),
    warn: vi.fn(),
  }
})

vi.mock("@milkdown/kit/core", () => ({
  Editor: mocks.editor,
  rootCtx: { token: "rootCtx" },
  defaultValueCtx: { token: "defaultValueCtx" },
}))

vi.mock("@milkdown/kit/utils", () => ({
  replaceAll: (markdown: string, flush?: boolean) => mocks.replaceAllAction(markdown, flush),
  get getMarkdown() {
    return mocks.getMarkdownExport
  },
}))

vi.mock("@milkdown/kit/preset/commonmark", () => ({ commonmark: vi.fn() }))
vi.mock("@milkdown/kit/preset/gfm", () => ({ gfm: vi.fn() }))
vi.mock("@milkdown/kit/plugin/history", () => ({ history: vi.fn() }))
vi.mock("@milkdown/kit/plugin/listener", () => ({
  listener: vi.fn(),
  listenerCtx: { token: "listenerCtx" },
}))
vi.mock("@milkdown/plugin-math", () => ({ math: vi.fn() }))
vi.mock("@milkdown/theme-nord", () => ({ nord: vi.fn() }))
vi.mock("@milkdown/theme-nord/style.css?inline", () => ({
  default: ".milkdown { color: inherit; }",
}))

vi.mock("@milkdown/react", async () => {
  const React = await import("react")
  return {
    MilkdownProvider: ({ children }: { children?: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    Milkdown: () => React.createElement("div", { "data-testid": "milkdown-root" }),
    useEditor: (factory: (root: HTMLElement) => unknown) => {
      const factoryRef = React.useRef(factory)
      factoryRef.current = factory
      React.useEffect(() => {
        factoryRef.current(document.createElement("div"))
      }, [])
      if (mocks.editorHandleState.returnUndefinedHandle) {
        return undefined
      }
      return {
        loading: mocks.editorHandleState.loading,
        get: mocks.editorHandleState.get,
      }
    },
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: (path: string) => mocks.fileExists(path),
    createDirectory: (dir: string) => mocks.createDirectory(dir),
    writeFileAtomic: (path: string, content: string) => mocks.writeFileAtomic(path, content),
    listDirectory: (path: string) => mocks.listDirectory(path),
  }
})

vi.mock("@/lib/wikilink-index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wikilink-index")>()
  return {
    ...actual,
    loadPageHoverPreview: (path: string, dataVersion: number) =>
      mocks.loadPageHoverPreview(path, dataVersion),
    loadBacklinksForPage: () => mocks.loadBacklinksForPage(),
  }
})

vi.mock("@/lib/open-external-url", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/open-external-url")>()
  return {
    ...actual,
    openExternalUrl: (url: string) => mocks.openExternalUrl(url),
  }
})

vi.mock("@/lib/markdown-image-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/markdown-image-resolver")>()
  return {
    ...actual,
    resolveMarkdownImageSrc: (src: string, projectPath: string | null) =>
      mocks.resolveMarkdownImageSrc(src, projectPath),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      <T,>(selector: (s: MockWikiStoreState) => T) => selector(mocks.storeState),
      { getState: () => mocks.storeState },
    ),
  }
})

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

vi.mock("@/components/editor/frontmatter-panel", () => ({
  FrontmatterPanel: () => <div data-testid="frontmatter-panel" />,
}))

vi.mock("@/components/editor/wiki-gating-progress", () => ({
  ChapterGatingProgress: () => <div data-testid="chapter-gating-progress" />,
}))

vi.mock("@/components/mermaid-diagram", () => ({
  MermaidDiagram: ({ code }: { code: string }) => (
    <div data-testid="mock-mermaid-diagram">{code}</div>
  ),
}))

import { WikiReader } from "./wiki-reader"
import { WikiEditor } from "./wiki-editor"
import MilkdownWysiwygEditorDefault, { MilkdownWysiwygEditor } from "./milkdown-wysiwyg-editor"
import { WikiEditorInlineHints } from "./wiki-editor-inline-hints"
import {
  clearWikilinkMeasureCache,
  computeWikilinkPopoverPosition,
  WikilinkAutocompletePopover,
} from "./wikilink-autocomplete"

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve())
  })
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
  act(() => {
    setter?.call(textarea, value)
    textarea.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

function queryTextarea(container: HTMLElement): HTMLTextAreaElement {
  const el = container.querySelector("textarea")
  if (!el) throw new Error("textarea not found")
  return el as HTMLTextAreaElement
}

function makeDomRect(overrides: Partial<DOMRect> = {}): DOMRect {
  const left = overrides.left ?? 40
  const top = overrides.top ?? 120
  const width = overrides.width ?? 480
  const height = overrides.height ?? 140
  return {
    left,
    top,
    width,
    height,
    right: overrides.right ?? left + width,
    bottom: overrides.bottom ?? top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

function resetMocks(): void {
  vi.clearAllMocks()
  mocks.resetMilkdownCbs()
  mocks.storeState.project = null
  mocks.storeState.fileTree = []
  mocks.storeState.selectedFile = null
  mocks.storeState.focusMode = false
  mocks.storeState.dataVersion = 0
  mocks.storeState.setSelectedFile = vi.fn((path: string | null) => {
    mocks.storeState.selectedFile = path
  })
  mocks.storeState.setFileTree = vi.fn((tree: FileNode[]) => {
    mocks.storeState.fileTree = tree
  })
  mocks.storeState.bumpDataVersion = vi.fn(() => {
    mocks.storeState.dataVersion = (mocks.storeState.dataVersion ?? 0) + 1
  })
  mocks.storeState.setActiveView = vi.fn()

  mocks.editor.status = "Created"
  mocks.editor.action = mocks.editorAction
  mocks.editorAction.mockImplementation((fn: unknown) => {
    if (typeof fn === "function") {
      return (fn as (ctx: unknown) => unknown)(mocks.mockCtx)
    }
    return undefined
  })
  mocks.getMarkdownImpl.mockImplementation(() => (_ctx: unknown): unknown => "serialized-markdown")
  mocks.getMarkdownExport = mocks.getMarkdownImpl
  mocks.editorHandleState.loading = false
  mocks.editorHandleState.get = () => mocks.editor
  mocks.editorHandleState.returnUndefinedHandle = false
  // 重新绑定回调捕获，确保 mounted/blur 回调总是被记录
  let mountedHandler: ((ctx: unknown) => void) | null = null
  let blurHandler: ((ctx: unknown) => void) | null = null
  mocks.listenerManager.mounted = vi.fn((cb: (ctx: unknown) => void) => {
    mountedHandler = cb
  })
  mocks.listenerManager.blur = vi.fn((cb: (ctx: unknown) => void) => {
    blurHandler = cb
  })
  mocks.getMountedCb = () => mountedHandler
  mocks.getBlurCb = () => blurHandler

  mocks.loadPageHoverPreview.mockResolvedValue({
    title: "目标页面",
    type: "entity",
    tags: ["人物"],
    summary: "这是预加载的词条摘要。",
    path: "/p/wiki/目标页面.md",
  })
  mocks.resolveMarkdownImageSrc.mockImplementation((src: string) => `resolved:${src}`)
  mocks.openExternalUrl.mockResolvedValue(undefined)
  mocks.fileExists.mockResolvedValue(false)
  mocks.createDirectory.mockResolvedValue(undefined)
  mocks.writeFileAtomic.mockResolvedValue(undefined)
  mocks.listDirectory.mockResolvedValue([])
}

beforeEach(() => {
  setupDomGlobals()
  clearAllEditorUnsaved()
  clearWikilinkMeasureCache()
  resetMocks()
})

afterEach(() => {
  cleanup()
  clearAllEditorUnsaved()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ══════════════════════════════════════════════════════════════════════════════
// 1. WikiReader
// ══════════════════════════════════════════════════════════════════════════════

describe("WikiReader coverage", () => {
  const FULL_MARKDOWN = [
    "# 一级标题",
    "## 二级标题",
    "### 三级标题",
    "#### 四级标题",
    "",
    "普通段落文本。",
    "",
    "- 无序甲",
    "- 无序乙",
    "",
    "1. 有序甲",
    "2. 有序乙",
    "",
    "> 引用块内容",
    "",
    "| 列甲 | 列乙 |",
    "| --- | --- |",
    "| 格甲 | 格乙 |",
    "",
    "![图片描述](cover.png)",
    "![](no-alt.png)",
    "![空图]()",
    "",
    "```ts",
    "const answer = 42",
    "```",
    "",
    "```mermaid",
    "graph TD; A-->B;",
    "```",
    "",
    "行内 `inlineCode` 片段",
  ].join("\n")

  it("渲染完整 Markdown 元素、RTL/LTR 方向及代码/Mermaid/图片转换", () => {
    render(<WikiReader body={FULL_MARKDOWN} />)

    expect(screen.getByText("一级标题", { selector: "h1" })).toBeInTheDocument()
    expect(screen.getByText("二级标题", { selector: "h2" })).toBeInTheDocument()
    expect(screen.getByText("三级标题", { selector: "h3" })).toBeInTheDocument()
    expect(screen.getByText("四级标题", { selector: "h4" })).toBeInTheDocument()
    expect(screen.getByText("普通段落文本。")).toBeInTheDocument()
    expect(screen.getByText("无序甲")).toBeInTheDocument()
    expect(screen.getByText("有序甲")).toBeInTheDocument()
    expect(screen.getByText("引用块内容")).toBeInTheDocument()
    expect(screen.getByText("列甲", { selector: "th" })).toBeInTheDocument()
    expect(screen.getByText("格甲", { selector: "td" })).toBeInTheDocument()
    expect(screen.getByText("const answer = 42", { selector: "code" })).toBeInTheDocument()
    expect(screen.getByTestId("mock-mermaid-diagram").textContent).toBe("graph TD; A-->B;")

    const inlineCode = screen.getByText("inlineCode")
    expect(inlineCode.className).toContain("rounded")
    expect(inlineCode.getAttribute("dir")).toBe("ltr")

    const img = screen.getByAltText("图片描述") as HTMLImageElement
    expect(img.getAttribute("src")).toBe("resolved:cover.png")
    expect(img.getAttribute("data-mdsrc")).toBe("cover.png")

    const emptyImg = screen.getByAltText("空图") as HTMLImageElement
    expect(emptyImg.getAttribute("data-mdsrc")).toBe("")

    cleanup()
    render(<WikiReader body="مرحبا بالعالم" />)
    const rtlDiv = document.querySelector("[dir]")
    expect(rtlDiv?.getAttribute("dir")).toBe("rtl")
    expect(rtlDiv?.getAttribute("lang")).toBe("ar")
  })

  it("索引构建与路径/文件名解析：重复节点、非 md、.md 裸名、空目录、绝对与相对路径、raw 隔离", () => {
    mocks.storeState.project = { id: "p1", name: "Book", path: "/p" }
    mocks.storeState.fileTree = [
      {
        is_dir: true,
        name: "raw",
        path: "/p/raw",
        children: [{ is_dir: false, name: "来源页.md", path: "/p/raw/来源页.md" }],
      },
      {
        is_dir: true,
        name: "wiki",
        path: "/p/wiki",
        children: [
          { is_dir: true, name: "empty-dir", path: "/p/wiki/empty-dir" },
          {
            is_dir: true,
            name: "entities",
            path: "/p/wiki/entities",
            children: [
              { is_dir: false, name: "林砚.md", path: "/p/wiki/entities/林砚.md" },
              // 重复路径/名称，触发 !index.has(...) 的假分支
              { is_dir: false, name: "林砚.md", path: "/p/wiki/entities/林砚.md" },
              { is_dir: false, name: "avatar.png", path: "/p/wiki/entities/avatar.png" },
              { is_dir: false, name: ".md", path: "/p/wiki/entities/.md" },
            ],
          },
          {
            is_dir: true,
            name: "other",
            path: "/p/wiki/other",
            children: [{ is_dir: false, name: "林砚.md", path: "/p/wiki/other/林砚.md" }],
          },
        ],
      },
    ]

    const body = [
      "[[林砚]]",
      "[[林砚.md|带后缀]]",
      "[[wiki/entities/林砚.md|相对路径]]",
      "[[/p/wiki/other/林砚.md|绝对路径]]",
      "[[wiki/entities/不存在.md|缺失路径]]",
      "[[来源页]]",
      "[**复合**标签](#林砚)",
      "[**纯元素**](#林砚)",
    ].join(" ")

    render(<WikiReader body={body} />)

    const bare = screen.getByText("林砚").closest("a") as HTMLAnchorElement
    const withExt = screen.getByText("带后缀").closest("a") as HTMLAnchorElement
    const relLink = screen.getByText("相对路径").closest("a") as HTMLAnchorElement
    const absLink = screen.getByText("绝对路径").closest("a") as HTMLAnchorElement
    const missPath = screen.getByText("缺失路径").closest("a") as HTMLAnchorElement
    const rawOnly = screen.getByText("来源页").closest("a") as HTMLAnchorElement

    expect(bare.getAttribute("data-wikilink-resolved")).toBe("true")
    expect(withExt.getAttribute("data-wikilink-resolved")).toBe("true")
    expect(relLink.getAttribute("data-wikilink-resolved")).toBe("true")
    expect(absLink.getAttribute("data-wikilink-resolved")).toBe("true")
    expect(missPath.getAttribute("data-wikilink-resolved")).toBe("false")
    expect(rawOnly.getAttribute("data-wikilink-resolved")).toBe("false")

    fireEvent.click(relLink)
    expect(mocks.storeState.setSelectedFile).toHaveBeenCalledWith("/p/wiki/entities/林砚.md")

    fireEvent.click(absLink)
    expect(mocks.storeState.setSelectedFile).toHaveBeenCalledWith("/p/wiki/other/林砚.md")

    fireEvent.click(missPath)
    expect(mocks.storeState.setSelectedFile).toHaveBeenCalledTimes(2)
  })

  it("外链成功/失败告警、危险协议拦截、无项目点击与非法百分号编码回退", async () => {
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("shell failed"))
    render(
      <WikiReader
        body="[外链](https://example.com) [危险](file:///C:/win.ini) [空链接]() [[无项目双链]]"
      />,
    )

    const extLink = screen.getByText("外链").closest("a") as HTMLAnchorElement
    expect(extLink.getAttribute("target")).toBe("_blank")
    fireEvent.mouseEnter(extLink)
    fireEvent.mouseLeave(extLink)
    fireEvent.click(extLink)
    await flushMicrotasks()
    expect(mocks.openExternalUrl).toHaveBeenCalledWith("https://example.com")
    expect(mocks.warn).toHaveBeenCalledWith(
      "wiki-reader",
      "failed to open external URL",
      expect.objectContaining({ error: "shell failed" }),
    )

    const badLink = screen.getByText("危险").closest("a") as HTMLAnchorElement
    expect(badLink.hasAttribute("href")).toBe(false)
    fireEvent.click(badLink)
    expect(mocks.openExternalUrl).toHaveBeenCalledTimes(1)

    const emptyLink = screen.getByText("空链接").closest("a") as HTMLAnchorElement
    expect(emptyLink.hasAttribute("href")).toBe(false)

    // 无项目时点击/悬浮 wikilink 均安全早退
    const noProjLink = screen.getByText("无项目双链").closest("a") as HTMLAnchorElement
    fireEvent.mouseEnter(noProjLink)
    fireEvent.mouseLeave(noProjLink)
    fireEvent.click(noProjLink)
    expect(mocks.storeState.setSelectedFile).not.toHaveBeenCalled()

    cleanup()
    mocks.storeState.project = { id: "p1", name: "Book", path: "/p" }
    render(<WikiReader body="[坏编码](#%E0%A4%A)" />)
    fireEvent.click(screen.getByText("坏编码").closest("a") as HTMLAnchorElement)
    expect(mocks.warn).toHaveBeenCalledWith(
      "wiki-reader",
      "decode wikilink href fallback",
      expect.objectContaining({ error: expect.any(String) }),
    )
  })

  it("悬浮预览全生命周期：计时器重置、保持展开、过期请求丢弃、点击跳转与卸载清理", async () => {
    vi.useFakeTimers()
    mocks.storeState.project = { id: "p1", name: "Book", path: "/p" }
    mocks.storeState.dataVersion = undefined
    mocks.storeState.fileTree = [
      { is_dir: false, name: "甲页.md", path: "/p/wiki/甲页.md" },
      { is_dir: false, name: "乙页.md", path: "/p/wiki/乙页.md" },
    ]

    let resolveFirst!: (v: { title: string; type: string; tags: string[]; summary: string; path: string }) => void
    mocks.loadPageHoverPreview.mockImplementationOnce(
      () => new Promise((res) => { resolveFirst = res }),
    )

    const { unmount } = render(<WikiReader body="[[甲页]] [[乙页]]" />)
    const linkA = screen.getByText("甲页").closest("a") as HTMLAnchorElement
    const linkB = screen.getByText("乙页").closest("a") as HTMLAnchorElement

    // 悬停 A 后在 220ms 前移开 → 取消 showTimer 并调度 hideTimer
    fireEvent.mouseEnter(linkA)
    fireEvent.mouseLeave(linkA)
    // 再次移开覆盖已有 hideTimer
    fireEvent.mouseLeave(linkA)

    // 悬停 A，立即改悬停 B → 触发 clearTimers 清理已有 showTimer
    fireEvent.mouseEnter(linkA)
    fireEvent.mouseEnter(linkB)
    // 再改悬停 A 并等 220ms 发起挂起中的 preview 请求
    fireEvent.mouseEnter(linkA)
    await act(async () => {
      vi.advanceTimersByTime(220)
    })
    expect(screen.getByTestId("wikilink-hover-card")).toBeInTheDocument()

    // 在请求 A 尚未 resolve 时，悬停 B 并让 B 展示；随后 resolve A 应被 reqSeq 丢弃
    fireEvent.mouseEnter(linkB)
    await act(async () => {
      vi.advanceTimersByTime(220)
      await Promise.resolve()
    })
    resolveFirst({
      title: "过期的甲页",
      type: "entity",
      tags: [],
      summary: "过期摘要",
      path: "/p/wiki/甲页.md",
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByText("过期摘要")).toBeNull()
    expect(screen.getByText("这是预加载的词条摘要。")).toBeInTheDocument()

    // 离开链接触发 hideTimer，但在 180ms 内移入卡片触发 keepOpen 阻止关闭
    fireEvent.mouseLeave(linkB)
    const card = screen.getByTestId("wikilink-hover-card")
    fireEvent.mouseEnter(card)
    await act(async () => {
      vi.advanceTimersByTime(250)
    })
    expect(screen.getByTestId("wikilink-hover-card")).toBeInTheDocument()

    // 点击卡片内打开页面按钮 → dismiss + setSelectedFile
    fireEvent.click(screen.getByTestId("wikilink-hover-open-btn"))
    expect(mocks.storeState.setSelectedFile).toHaveBeenCalledWith("/p/wiki/乙页.md")
    expect(screen.queryByTestId("wikilink-hover-card")).toBeNull()

    // 离开并等待 180ms 自动隐藏（连续 mouseLeave 覆盖 clearTimeout(hideTimer) 分支）
    fireEvent.mouseEnter(linkB)
    await act(async () => {
      vi.advanceTimersByTime(220)
      await Promise.resolve()
    })
    fireEvent.mouseLeave(screen.getByTestId("wikilink-hover-card"))
    fireEvent.mouseLeave(screen.getByTestId("wikilink-hover-card"))
    await act(async () => {
      vi.advanceTimersByTime(180)
    })
    expect(screen.queryByTestId("wikilink-hover-card")).toBeNull()

    // 预览请求返回前卡片已因 180ms 隐藏（reqSeq 未变但 prev=null）→ setHoverState 保留 null
    let resolveAfterHide!: (v: { title: string; type: string; tags: string[]; summary: string; path: string }) => void
    mocks.loadPageHoverPreview.mockImplementationOnce(
      () => new Promise((res) => { resolveAfterHide = res }),
    )
    fireEvent.mouseEnter(linkA)
    await act(async () => {
      vi.advanceTimersByTime(220)
    })
    fireEvent.mouseLeave(linkA)
    await act(async () => {
      vi.advanceTimersByTime(180)
    })
    expect(screen.queryByTestId("wikilink-hover-card")).toBeNull()
    resolveAfterHide({
      title: "迟到预览",
      type: "entity",
      tags: [],
      summary: "迟到摘要",
      path: "/p/wiki/甲页.md",
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId("wikilink-hover-card")).toBeNull()

    // 卸载时清理未决定时器
    fireEvent.mouseEnter(linkB)
    unmount()
  })

  it("断链悬浮一键建卡：新建、已存在跳过写入、非法/保留名拦截、写盘异常与无刷新函数回退", async () => {
    vi.useFakeTimers()
    mocks.storeState.project = { id: "p1", name: "Book", path: "/p" }
    mocks.storeState.fileTree = []
    mocks.listDirectory.mockResolvedValue([
      { is_dir: false, name: "新人物.md", path: "/p/wiki/entities/新人物.md" },
    ])

    const { rerender } = render(
      <WikiReader
        body="[[新人物.md|新人物]] [[已存在页]] [[CON]] [[...]] [　](#空白标题)"
      />,
    )

    // 1. 新建缺失词条（含 .md 后缀清理 + createDirectory + writeFileAtomic + listDirectory + bumpDataVersion）
    fireEvent.mouseEnter(screen.getByText("新人物").closest("a") as HTMLAnchorElement)
    await act(async () => {
      vi.advanceTimersByTime(220)
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("wikilink-hover-create-btn"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.createDirectory).toHaveBeenCalledWith("/p/wiki/entities")
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/wiki/entities/新人物.md",
      expect.stringContaining("# 新人物"),
    )
    expect(mocks.storeState.setFileTree).toHaveBeenCalled()
    expect(mocks.storeState.bumpDataVersion).toHaveBeenCalled()
    expect(mocks.storeState.setSelectedFile).toHaveBeenCalledWith("/p/wiki/entities/新人物.md")

    // 2. 目标已存在时跳过写文件，且 setFileTree/bumpDataVersion 为 undefined 时安全跳过
    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.storeState.setFileTree = undefined
    mocks.storeState.bumpDataVersion = undefined
    mocks.createDirectory.mockClear()
    mocks.writeFileAtomic.mockClear()
    fireEvent.mouseEnter(screen.getByText("已存在页").closest("a") as HTMLAnchorElement)
    await act(async () => {
      vi.advanceTimersByTime(220)
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("wikilink-hover-create-btn"))
      await Promise.resolve()
    })
    expect(mocks.createDirectory).not.toHaveBeenCalled()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(mocks.storeState.setSelectedFile).toHaveBeenCalledWith("/p/wiki/entities/已存在页.md")

    // 3. Windows 保留名 CON 与纯点号 ... 均返回 null，不触发 fileExists
    mocks.fileExists.mockClear()
    for (const label of ["CON", "..."]) {
      fireEvent.mouseEnter(screen.getByText(label).closest("a") as HTMLAnchorElement)
      await act(async () => {
        vi.advanceTimersByTime(220)
      })
      await act(async () => {
        fireEvent.click(screen.getByTestId("wikilink-hover-create-btn"))
        await Promise.resolve()
      })
    }
    expect(mocks.fileExists).not.toHaveBeenCalled()

    // 4. 空白 label 退回 safeName，且写入抛错时记录 logger.warn
    mocks.fileExists.mockResolvedValueOnce(false)
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    const anchors = Array.from(document.querySelectorAll("a"))
    const blankAnchor = anchors[anchors.length - 1] as HTMLAnchorElement
    fireEvent.mouseEnter(blankAnchor)
    await act(async () => {
      vi.advanceTimersByTime(220)
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("wikilink-hover-create-btn"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.warn).toHaveBeenCalledWith(
      "wiki-reader",
      "failed to create missing wikilink page",
      expect.objectContaining({ error: "disk full" }),
    )

    // 5. 悬浮卡片已展示期间项目被清空，点击创建命中 if (!wikiRoot) return
    mocks.storeState.project = null
    rerender(
      <WikiReader
        body="[[新人物.md|新人物]] [[已存在页]] [[CON]] [[...]] [　](#空白标题) "
      />,
    )
    mocks.fileExists.mockClear()
    await act(async () => {
      fireEvent.click(screen.getByTestId("wikilink-hover-create-btn"))
      await Promise.resolve()
    })
    expect(mocks.fileExists).not.toHaveBeenCalled()
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// 2. MilkdownWysiwygEditor
// ══════════════════════════════════════════════════════════════════════════════

describe("MilkdownWysiwygEditor coverage", () => {
  it("注入单次 nord 主题样式层，导出默认组件，支持 markdownUpdated/mounted/blur/unmount 与外部同步", async () => {
    expect(MilkdownWysiwygEditorDefault).toBe(MilkdownWysiwygEditor)
    document.head.querySelectorAll('style[data-qmai-milkdown-theme="nord"]').forEach((el) => el.remove())

    const onSave = vi.fn()
    const { rerender, unmount } = render(
      <MilkdownWysiwygEditor content="初始内容" onSave={onSave} />,
    )
    await flushMicrotasks()

    expect(screen.getByTestId("milkdown-root")).toBeInTheDocument()
    expect(document.head.querySelectorAll('style[data-qmai-milkdown-theme="nord"]')).toHaveLength(1)

    // mounted 回调初始化序列化基线；第二次调用不再覆写基线
    mocks.getMarkdownImpl.mockReturnValue(() => "初始基线")
    act(() => {
      mocks.getMountedCb()?.(mocks.mockCtx)
      mocks.getMountedCb()?.(mocks.mockCtx)
    })

    // markdownUpdated 与基线一致时去重不触发 onSave
    act(() => {
      mocks.getMarkdownUpdatedCb()?.(mocks.mockCtx, "初始基线")
    })
    expect(onSave).not.toHaveBeenCalled()

    // 真实编辑触发 markDirty + onSave
    act(() => {
      mocks.getMarkdownUpdatedCb()?.(mocks.mockCtx, "编辑后内容")
    })
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledWith("编辑后内容")
    expect(hasRegisteredUnsavedEdits()).toBe(true)

    // blur 读取到未变化内容不重复触发；读取到新内容立即触发
    mocks.getMarkdownImpl.mockReturnValue(() => "编辑后内容")
    act(() => {
      mocks.getBlurCb()?.(mocks.mockCtx)
    })
    expect(onSave).toHaveBeenCalledTimes(1)

    mocks.getMarkdownImpl.mockReturnValue(() => "失焦尾部补充")
    act(() => {
      mocks.getBlurCb()?.(mocks.mockCtx)
    })
    expect(onSave).toHaveBeenCalledTimes(2)
    expect(onSave).toHaveBeenLastCalledWith("失焦尾部补充")

    // 外部 content 同步期间若 listener 触发 markdownUpdated/blur，因 isSyncingExternalRef 为真直接吞掉不回声
    mocks.editorAction.mockImplementationOnce((_action: unknown) => {
      mocks.getMarkdownUpdatedCb()?.(mocks.mockCtx, "同步中回声")
      mocks.getBlurCb()?.(mocks.mockCtx)
      return undefined
    })
    // replaceAll 后的 readEditorMarkdown 返回 null 时，基线回退为 content
    mocks.editorAction.mockImplementationOnce(() => 123)
    rerender(<MilkdownWysiwygEditor content="外部更新版本" onSave={onSave} />)
    await flushMicrotasks()
    expect(mocks.replaceAllAction).toHaveBeenCalledWith("外部更新版本", true)
    expect(onSave).toHaveBeenCalledTimes(2)

    // 卸载阶段通过 readEditorMarkdown 刷出未落盘尾部修改
    mocks.editorAction.mockImplementationOnce(() => "卸载前最终稿")
    unmount()
    expect(onSave).toHaveBeenCalledTimes(3)
    expect(onSave).toHaveBeenLastCalledWith("卸载前最终稿")
  })

  it("防御分支：getMarkdown 缺失/抛错/非字符串、editor 未就绪/loading/无 action/无 handle", async () => {
    const onSave = vi.fn()
    mocks.storeState.dataVersion = undefined
    mocks.editorHandleState.loading = true
    const view1 = render(<MilkdownWysiwygEditor content="A" onSave={onSave} />)
    // 样式层已存在，第二次挂载命中早退分支
    expect(document.head.querySelectorAll('style[data-qmai-milkdown-theme="nord"]')).toHaveLength(1)

    // loading=true 时 content 变更跳过 replaceAll
    view1.rerender(<MilkdownWysiwygEditor content="B" onSave={onSave} />)
    await flushMicrotasks()
    expect(mocks.replaceAllAction).not.toHaveBeenCalled()

    // mounted/blur 在 ctx=null、非字符串、抛错与 getMarkdown 非函数时均安全返回 null
    act(() => {
      mocks.getMountedCb()?.(null)
      mocks.getBlurCb()?.(null)
    })

    mocks.getMarkdownImpl.mockReturnValue(() => 999)
    act(() => {
      mocks.getBlurCb()?.(mocks.mockCtx)
    })

    mocks.getMarkdownImpl.mockReturnValue(() => {
      throw new Error("ctx serialize boom")
    })
    act(() => {
      mocks.getBlurCb()?.(mocks.mockCtx)
    })
    expect(mocks.warn).toHaveBeenCalledWith(
      "MilkdownWysiwygEditor",
      "failed to serialize markdown from editor ctx",
      expect.objectContaining({ error: "ctx serialize boom" }),
    )

    // readEditorMarkdown: editor.status !== "Created" 时返回 null
    mocks.editor.status = "Destroyed"
    view1.unmount()
    expect(onSave).not.toHaveBeenCalled()

    // readEditorMarkdown: action 抛错时记录 logger.warn
    mocks.editor.status = undefined
    mocks.editorHandleState.loading = false
    mocks.getMarkdownImpl.mockReturnValue(() => "ok")
    const view2 = render(<MilkdownWysiwygEditor content="C" onSave={onSave} />)
    await flushMicrotasks()
    mocks.editorAction.mockImplementationOnce(() => {
      throw new Error("editor action boom")
    })
    view2.unmount()
    expect(mocks.warn).toHaveBeenCalledWith(
      "MilkdownWysiwygEditor",
      "failed to serialize markdown from editor instance",
      expect.objectContaining({ error: "editor action boom" }),
    )

    // editor.action 不是函数 + get 返回 undefined + handle 为 undefined + getMarkdown 非函数
    mocks.editor.action = undefined
    const view3 = render(<MilkdownWysiwygEditor content="D" onSave={onSave} />)
    view3.unmount()

    mocks.editorHandleState.get = () => undefined
    const view4 = render(<MilkdownWysiwygEditor content="E" onSave={onSave} />)
    view4.rerender(<MilkdownWysiwygEditor content="F" onSave={onSave} />)
    await flushMicrotasks()
    view4.unmount()

    mocks.editorHandleState.returnUndefinedHandle = true
    mocks.getMarkdownExport = null
    const view5 = render(<MilkdownWysiwygEditor content="G" onSave={onSave} />)
    act(() => {
      mocks.getBlurCb()?.(mocks.mockCtx)
    })
    view5.unmount()
    expect(onSave).not.toHaveBeenCalled()
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// 3. WikiEditorInlineHints
// ══════════════════════════════════════════════════════════════════════════════

describe("WikiEditorInlineHints coverage", () => {
  const MIXED_HINTS_TEXT = [
    "他感到非常愤怒，却一言不发。",
    "本座掏出手机扫了个二维码。",
  ].join("\n")

  it("覆盖 Show/Tell 与角色口吻两类边栏/弹窗展示、定位、采纳去重、移除笔记、关闭与开关切换", () => {
    const onLocateHint = vi.fn()
    const onAdoptHintNote = vi.fn()
    render(
      <WikiEditorInlineHints
        filePath="/book/wiki/ch1.md"
        text={MIXED_HINTS_TEXT}
        showWavyGutter
        onLocateHint={onLocateHint}
        onAdoptHintNote={onAdoptHintNote}
      />,
    )

    // 边栏同时渲染 show-tell（L1）与 voice（L2）两类样式
    const line1Btn = screen.getByTestId("inline-hint-gutter-line-1")
    const line2Btn = screen.getByTestId("inline-hint-gutter-line-2")
    expect(line1Btn.getAttribute("data-hint-kind")).toBe("show-tell")
    expect(line2Btn.getAttribute("data-hint-kind")).toBe("voice")

    // 点击 L1 边栏打开弹窗并定位
    fireEvent.click(line1Btn)
    expect(screen.getByTestId("inline-hints-popover")).toBeInTheDocument()
    expect(onLocateHint).toHaveBeenCalledTimes(1)

    // 在弹窗内点击定位按钮
    const locateBtns = screen.getAllByText("定位")
    fireEvent.click(locateBtns[1]!)
    expect(onLocateHint).toHaveBeenCalledTimes(2)

    // 连续采纳同一提示（同 batch 内第二次点击命中 prev.some 去重分支）
    const adoptBtns = screen.getAllByText("采纳为建议笔记")
    const firstAdoptBtn = adoptBtns[0]!
    act(() => {
      firstAdoptBtn.click()
      firstAdoptBtn.click()
    })
    expect(screen.getByTestId("inline-hints-notes-badge")).toBeInTheDocument()
    expect(screen.getByTestId("inline-hint-notes-list")).toBeInTheDocument()

    // 移除笔记
    const removeBtn = screen.getByLabelText("移除笔记")
    fireEvent.click(removeBtn)
    expect(screen.queryByTestId("inline-hint-notes-list")).toBeNull()

    // 忽略剩余条目后显示空态，点关闭按钮收起弹窗
    const dismissBtn = screen.getByText("忽略本条")
    fireEvent.click(dismissBtn)
    expect(screen.getByTestId("inline-hints-empty")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("inline-hints-popover-close"))
    expect(screen.queryByTestId("inline-hints-popover")).toBeNull()

    // 重新通过 trigger 按钮展开/收起（无待提醒项分支）
    const trigger = screen.getByTestId("tidy-scan-popover-trigger")
    fireEvent.click(trigger)
    expect(screen.getByTestId("inline-hints-popover")).toBeInTheDocument()
    fireEvent.click(trigger)
    expect(screen.queryByTestId("inline-hints-popover")).toBeNull()

    // 关闭审校开关后隐藏触发器与边栏
    fireEvent.click(screen.getByTestId("tidy-scan-toggle"))
    expect(screen.queryByTestId("tidy-scan-popover-trigger")).toBeNull()
  })

  it("defaultEnabled=false 跳过防抖；文本防抖更新与 filePath 变更纵深重置状态", async () => {
    vi.useFakeTimers()
    const { rerender } = render(
      <WikiEditorInlineHints
        filePath="/book/ch1.md"
        text="平静开场。"
        defaultEnabled={false}
        showWavyGutter={false}
      />,
    )
    expect(screen.queryByTestId("tidy-scan-popover-trigger")).toBeNull()

    // 开启开关后修改文本，在 250ms 防抖窗口内连续变更会取消旧定时器
    fireEvent.click(screen.getByTestId("tidy-scan-toggle"))
    rerender(
      <WikiEditorInlineHints
        filePath="/book/ch1.md"
        text="他感到非常愤怒"
        defaultEnabled={false}
        showWavyGutter
      />,
    )
    rerender(
      <WikiEditorInlineHints
        filePath="/book/ch1.md"
        text={MIXED_HINTS_TEXT}
        defaultEnabled={false}
        showWavyGutter
      />,
    )
    expect(screen.queryByTestId("inline-hint-gutter")).toBeNull()
    await act(async () => {
      vi.advanceTimersByTime(260)
    })
    expect(screen.getByTestId("inline-hint-gutter")).toBeInTheDocument()

    // 展开弹窗并忽略一条，随后切换 filePath 应立即重置弹窗、忽略集、笔记和 debouncedText
    fireEvent.click(screen.getByTestId("tidy-scan-popover-trigger"))
    fireEvent.click(screen.getAllByText("忽略本条")[0]!)
    rerender(
      <WikiEditorInlineHints
        filePath="/book/ch2.md"
        text={MIXED_HINTS_TEXT}
        defaultEnabled={false}
        showWavyGutter
      />,
    )
    expect(screen.queryByTestId("inline-hints-popover")).toBeNull()
    fireEvent.click(screen.getByTestId("tidy-scan-popover-trigger"))
    expect(screen.getAllByText("忽略本条")).toHaveLength(2)
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// 4. WikilinkAutocompletePopover & computeWikilinkPopoverPosition
// ══════════════════════════════════════════════════════════════════════════════

describe("WikilinkAutocomplete coverage", () => {
  const SAMPLE_CANDIDATES: WikilinkCandidate[] = [
    { slug: "char-a", label: "角色甲", path: "/p/wiki/characters/char-a.md", relativePath: "characters/char-a.md", category: "character" },
    { slug: "ch-1", label: "第一章", path: "/p/wiki/chapters/ch-1.md", relativePath: "chapters/ch-1.md", category: "chapter" },
    { slug: "out-1", label: "主大纲", path: "/p/wiki/outlines/out-1.md", relativePath: "outlines/out-1.md", category: "outline" },
    { slug: "world-1", label: "青石镇", path: "/p/wiki/world/world-1.md", relativePath: "world/world-1.md", category: "world" },
    { slug: "note-1", label: "杂项设定", path: "/p/wiki/misc/note-1.md", relativePath: "misc/note-1.md", category: "other" },
  ]

  it("弹窗渲染所有 5 种分类图标、激活态、鼠标悬停/按下/选择、空查询与空候选、内外点击关闭", () => {
    const onSelect = vi.fn()
    const onHoverIndex = vi.fn()
    const onDismiss = vi.fn()

    const { rerender, unmount } = render(
      <WikilinkAutocompletePopover
        candidates={SAMPLE_CANDIDATES}
        activeIndex={1}
        query="青"
        position={{ left: 100, top: 200, placement: "above" }}
        onSelect={onSelect}
        onHoverIndex={onHoverIndex}
        onDismiss={onDismiss}
      />,
    )

    const popover = screen.getByTestId("wikilink-autocomplete-popover")
    expect(popover.style.transform).toBe("translateY(-100%)")
    expect(screen.getByText("[[青")).toBeInTheDocument()

    const options = screen.getAllByRole("option")
    expect(options).toHaveLength(5)
    expect(options[1]?.getAttribute("aria-selected")).toBe("true")

    const worldBtn = screen.getByTestId("wikilink-candidate-world-1")
    fireEvent.mouseDown(worldBtn)
    fireEvent.mouseEnter(worldBtn)
    expect(onHoverIndex).toHaveBeenCalledWith(3)
    fireEvent.click(worldBtn)
    expect(onSelect).toHaveBeenCalledWith(SAMPLE_CANDIDATES[3])

    // 弹窗内部 mousedown 不触发 onDismiss；外部 mousedown 触发 onDismiss
    fireEvent.mouseDown(popover)
    expect(onDismiss).not.toHaveBeenCalled()
    fireEvent.mouseDown(document.body)
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // 空候选列表 + 空查询 + below 定位
    rerender(
      <WikilinkAutocompletePopover
        candidates={[]}
        activeIndex={0}
        query=""
        position={{ left: 50, top: 80, placement: "below" }}
        onSelect={onSelect}
        onHoverIndex={onHoverIndex}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.getByTestId("wikilink-autocomplete-empty")).toBeInTheDocument()
    expect(screen.getByText("[[...")).toBeInTheDocument()
    expect(screen.getByTestId("wikilink-autocomplete-popover").style.transform).toBe("")

    unmount()
  })

  it("computeWikilinkPopoverPosition 覆盖镜像复用/重建、样式缓存、空白 whiteSpace/lineHeight 回退与四类视口垂直钳制", () => {
    const origH = window.innerHeight
    const origW = window.innerWidth
    try {
      // 尚未创建 mirror 时 clearWikilinkMeasureCache 安全早退
      clearWikilinkMeasureCache()

      const ta = document.createElement("textarea")
      ta.value = "前文 [[林"
      ta.style.fontSize = "16px"
      ta.style.lineHeight = "normal"
      document.body.appendChild(ta)

      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 })
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 })

      // 情形 A：whiteSpace 为空串回退 "pre-wrap"，lineHeight 非数值回退 26，rect.width=0 回退 clientWidth，spaceBelow >= clampedHeight -> below
      const origGetComputedStyle = window.getComputedStyle.bind(window)
      vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
        const computed = origGetComputedStyle(el)
        return new Proxy(computed, {
          get(target, prop) {
            if (prop === "whiteSpace") return ""
            if (prop === "lineHeight") return "normal"
            return Reflect.get(target, prop)
          },
        })
      })
      vi.spyOn(ta, "getBoundingClientRect").mockReturnValue(makeDomRect({ left: 20, top: 80, width: 0, height: 100 }))
      const posBelowFit = computeWikilinkPopoverPosition(ta, -5, 200)
      expect(posBelowFit.placement).toBe("below")

      // 相同 textarea/文本/偏移再次测量命中 canReuseMirrorOffsets 缓存
      const mirror = document.querySelector('[data-qmai-wikilink-measure-mirror="true"]') as HTMLDivElement
      expect(mirror).not.toBeNull()
      const rectSpy = vi.spyOn(mirror, "getBoundingClientRect")
      computeWikilinkPopoverPosition(ta, 0, 200)
      expect(rectSpy).not.toHaveBeenCalled()

      // 情形 B：spaceBelow < clampedHeight 且 spaceAbove >= clampedHeight -> above
      vi.spyOn(ta, "getBoundingClientRect").mockReturnValue(makeDomRect({ left: 950, top: 650, width: 480, height: 100 }))
      const posAboveFit = computeWikilinkPopoverPosition(ta, 3, 200)
      expect(posAboveFit.placement).toBe("above")
      expect(posAboveFit.left).toBeLessThanOrEqual(1000 - 300 - 12)

      // 情形 C：短视口上下均不足，spaceBelow >= spaceAbove -> below
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 360 })
      vi.spyOn(ta, "getBoundingClientRect").mockReturnValue(makeDomRect({ left: 40, top: 120, width: 480, height: 100 }))
      const posShortBelow = computeWikilinkPopoverPosition(ta, 3, 264)
      expect(posShortBelow.placement).toBe("below")

      // 情形 D：短视口上下均不足，spaceAbove > spaceBelow -> above
      vi.spyOn(ta, "getBoundingClientRect").mockReturnValue(makeDomRect({ left: 40, top: 220, width: 480, height: 100 }))
      const posShortAbove = computeWikilinkPopoverPosition(ta, 3, 264)
      expect(posShortAbove.placement).toBe("above")

      // 清理缓存与移除 mirror 后自动重建
      clearWikilinkMeasureCache()
      mirror.remove()
      const posRebuilt = computeWikilinkPopoverPosition(ta, 3, 264)
      expect(posRebuilt.placement).toBe("above")
      ta.remove()
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origH })
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origW })
    }
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// 5. WikiEditor & WritingTextarea
// ══════════════════════════════════════════════════════════════════════════════

function ControlledImmersiveEditor({
  content: initial,
  onSave,
  onSelectionAction,
  selectionActionDisabled,
  highlightRequest,
  onHighlightHandled,
  normalize = true,
}: {
  content: string
  onSave?: (md: string) => void
  onSelectionAction?: ComponentProps<typeof WikiEditor>["onSelectionAction"]
  selectionActionDisabled?: boolean
  highlightRequest?: PendingEditorHighlight | null
  onHighlightHandled?: () => void
  normalize?: boolean
}) {
  const [content, setContent] = useState(initial)
  return (
    <WikiEditor
      content={content}
      onSave={(md) => {
        onSave?.(md)
        setContent(normalize ? formatChapterWriting(md) : md)
      }}
      immersiveWriting
      onSelectionAction={onSelectionAction}
      selectionActionDisabled={selectionActionDisabled}
      highlightRequest={highlightRequest}
      onHighlightHandled={onHighlightHandled}
    />
  )
}

describe("WikiEditor coverage", () => {
  it("read/edit 模式切换、frontmatter、BacklinksPanel、inlineHintsKey 四种组合、focusMode 与 wrapBareMathBlocks", async () => {
    const onSave = vi.fn()
    // 组合 1：无 project、无 selectedFile
    const { rerender } = render(
      <WikiEditor content={"---\ntitle: 测试\n---\n\n\\begin{align}\nx=1\n\\end{align}"} onSave={onSave} defaultMode="read" />,
    )
    expect(screen.getByTestId("chapter-gating-progress")).toBeInTheDocument()
    expect(screen.getByTestId("frontmatter-panel")).toBeInTheDocument()

    // 切到 edit 模式 → wrapBareMathBlocks 包裹裸 math 块，保存拼回 rawBlock
    fireEvent.click(screen.getByTitle("编辑（Markdown 原文）"))
    expect(await screen.findByTestId("milkdown-root")).toBeInTheDocument()
    expect(mocks.mockCtx.set).toHaveBeenCalledWith(
      expect.objectContaining({ token: "defaultValueCtx" }),
      "$$\n\\begin{align}\nx=1\n\\end{align}\n$$",
    )
    act(() => {
      mocks.getMarkdownUpdatedCb()?.(mocks.mockCtx, "更新正文")
    })
    expect(onSave).toHaveBeenCalledWith("---\ntitle: 测试\n---\n\n更新正文")

    // 切回 read 模式
    fireEvent.click(screen.getByTitle("完成编辑"))
    expect(screen.getByTitle("编辑（Markdown 原文）")).toBeInTheDocument()

    // 组合 2：仅 project（无 selectedFile）；组合 3：仅 selectedFile（无 project）；组合 4：二者皆有（显示 BacklinksPanel）
    mocks.storeState.project = { id: "p1", name: "Book", path: "/book" }
    rerender(<WikiEditor content="普通正文" onSave={onSave} defaultMode="edit" />)
    expect(await screen.findByTestId("milkdown-root")).toBeInTheDocument()

    mocks.storeState.project = null
    mocks.storeState.selectedFile = "/book/wiki/a.md"
    rerender(<WikiEditor content="普通正文" onSave={onSave} defaultMode="read" />)

    mocks.storeState.project = { id: "p1", name: "Book", path: "/book" }
    mocks.storeState.focusMode = true
    rerender(<WikiEditor content={"---\ntitle: T\n---\n\n正文"} onSave={onSave} defaultMode="read" />)
    expect(screen.queryByTestId("chapter-gating-progress")).toBeNull()
    expect(screen.getByTestId("backlinks-panel-toggle")).toBeInTheDocument()

    // edit 模式下也渲染 BacklinksPanel
    rerender(<WikiEditor content={"---\ntitle: T\n---\n\n正文"} onSave={onSave} defaultMode="edit" />)
    expect(screen.getByTestId("backlinks-panel-toggle")).toBeInTheDocument()
  })

  it("沉浸写作：自动聚焦、快速重排路径、setRangeText 缩进插入、Ctrl+Z/Y 撤销重做与 IME 忽略", async () => {
    const onSave = vi.fn()
    mocks.storeState.focusMode = true
    const { container } = render(
      <WikiEditor content={"# 第1章\n\n第一段"} onSave={onSave} immersiveWriting />,
    )
    await act(async () => {
      await nextFrame()
    })

    const textarea = queryTextarea(container)
    expect(document.activeElement).toBe(textarea)

    // 模拟 scrollHeight > 0 以覆盖 autoResizeTextarea 同行快速扩展与免回流分支
    let mockScrollHeight = 120
    let mockClientHeight = 120
    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      get: () => mockScrollHeight,
    })
    Object.defineProperty(textarea, "clientHeight", {
      configurable: true,
      get: () => mockClientHeight,
    })

    // 触发一次完整 reflow 使 state.heightPx = 120
    setTextareaValue(textarea, "第一段\n第二段")
    await act(async () => {
      await nextFrame()
    })

    // 同行数增长且 scrollHeight <= clientHeight -> 快速早退分支
    setTextareaValue(textarea, "第一段\n第二段加字")
    await act(async () => {
      await nextFrame()
    })

    // 同行数增长且 scrollHeight > clientHeight -> 直接设置 height = scrollHeight 分支
    mockScrollHeight = 180
    setTextareaValue(textarea, "第一段\n第二段继续加字")
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.style.height).toBe("180px")

    // IME 组合键与修饰键 Enter 均跳过
    const beforeIme = textarea.value
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 })
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })
    fireEvent.keyDown(textarea, { key: "a" })
    expect(textarea.value).toBe(beforeIme)

    // setRangeText 成功修改 value 分支 + Ctrl+Z / Ctrl+Y 撤销重做
    const beforeEnter = textarea.value
    const setRangeSpy = vi.spyOn(textarea, "setRangeText")
    textarea.setSelectionRange(beforeEnter.length, beforeEnter.length)
    fireEvent.keyDown(textarea, { key: "Enter" })
    await act(async () => {
      await nextFrame()
    })
    expect(setRangeSpy).toHaveBeenCalledWith("\n　　", beforeEnter.length, beforeEnter.length, "end")
    expect(textarea.value).toBe(`${beforeEnter}\n　　`)

    // Ctrl+Z 撤销回到 Enter 前文本，Ctrl+Y 重做恢复
    fireEvent.keyDown(textarea, { key: "z", ctrlKey: true })
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe(beforeEnter)
    fireEvent.keyDown(textarea, { key: "y", ctrlKey: true })
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe(`${beforeEnter}\n　　`)
    setRangeSpy.mockRestore()

    // setRangeText 抛错 → logger.warn + 降级手动插入
    const failingSpy = vi.spyOn(textarea, "setRangeText").mockImplementation(() => {
      throw new Error("setRangeText denied")
    })
    try {
      const valueBeforeFallback = textarea.value
      textarea.setSelectionRange(valueBeforeFallback.length, valueBeforeFallback.length)
      fireEvent.keyDown(textarea, { key: "Enter" })
      await act(async () => {
        await nextFrame()
      })
      expect(textarea.value).toBe(`${valueBeforeFallback}\n　　`)
      expect(mocks.warn).toHaveBeenCalledWith(
        "wiki-editor",
        "setRangeText insertText failed",
        expect.objectContaining({ error: "setRangeText denied" }),
      )
    } finally {
      failingSpy.mockRestore()
    }
  })

  it("沉浸写作：快速 Enter 后立即输入 / 字符，延迟 rAF 不把光标倒退回 / 前面；同帧连击 Enter 撤销快照不漂移", async () => {
    const queuedRafs = new Map<number, FrameRequestCallback>()
    let rafSeq = 1
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = ++rafSeq
      queuedRafs.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      queuedRafs.delete(id)
    })
    const flushQueuedRafs = () => {
      const pending = Array.from(queuedRafs.values())
      queuedRafs.clear()
      act(() => {
        for (const cb of pending) cb(performance.now())
      })
    }

    try {
      const { container } = render(
        <WikiEditor content={"# 第1章\n\n第一段"} onSave={vi.fn()} immersiveWriting />,
      )
      flushQueuedRafs()

      const textarea = queryTextarea(container)
      textarea.focus()
      textarea.setSelectionRange(textarea.value.length, textarea.value.length)

      // 1. 按 Enter 插入缩进换行（rAF 尚未触发）
      fireEvent.keyDown(textarea, { key: "Enter" })
      expect(textarea.value).toBe("第一段\n　　")
      expect(queuedRafs.size).toBeGreaterThan(0)

      // 2. 在 rAF 执行前紧接着输入 "/" 字符，光标位于 "/" 之后（偏移 7）
      const afterSlash = `${textarea.value}/`
      act(() => {
        textarea.setRangeText("/", textarea.value.length, textarea.value.length, "end")
        textarea.dispatchEvent(new Event("input", { bubbles: true }))
      })
      expect(textarea.value).toBe(afterSlash)
      expect(textarea.selectionStart).toBe(afterSlash.length)

      // 3. rAF 执行时目标文本已变更为含 "/" 的内容，光标不应被拉回 "/" 前面
      flushQueuedRafs()
      expect(textarea.value).toBe(afterSlash)
      expect(textarea.selectionStart).toBe(afterSlash.length)
      expect(textarea.selectionEnd).toBe(afterSlash.length)

      // 4. 关闭斜杠命令菜单后，同帧连击两次 Enter（React 尚未 re-render）再逐次 Ctrl+Z 应精确回退每一步
      fireEvent.keyDown(textarea, { key: "Escape" })
      const beforeDoubleEnter = textarea.value
      act(() => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
      })
      expect(textarea.value).toBe(`${beforeDoubleEnter}\n　　\n　　`)

      fireEvent.keyDown(textarea, { key: "z", ctrlKey: true })
      flushQueuedRafs()
      expect(textarea.value).toBe(`${beforeDoubleEnter}\n　　`)

      fireEvent.keyDown(textarea, { key: "z", ctrlKey: true })
      flushQueuedRafs()
      expect(textarea.value).toBe(beforeDoubleEnter)
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it("沉浸写作：受控自回环短路、归一化缓存命中、外部变更聚焦与无标题保存", async () => {
    const onSave = vi.fn()
    const { container, unmount } = render(
      <ControlledImmersiveEditor content={"# 第4章\n\n这个是怎么回事呢?"} onSave={onSave} />,
    )
    await act(async () => {
      await nextFrame()
    })
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)

    // Enter 触发父组件归一化 → 命中归一化比对短路
    fireEvent.keyDown(textarea, { key: "Enter" })
    await act(async () => {
      await nextFrame()
    })
    expect(onSave).toHaveBeenCalled()
    unmount()

    // 非归一化受控模式：本地输入回传同构 content 命中 lastEmittedContentRef 短路
    const plainSave = vi.fn()
    const viewPlain = render(
      <ControlledImmersiveEditor content="裸文本" onSave={plainSave} normalize={false} />,
    )
    const taPlain = queryTextarea(viewPlain.container)
    setTextareaValue(taPlain, "裸文本新")
    await flushMicrotasks()
    expect(plainSave).toHaveBeenCalledWith("裸文本新")
    viewPlain.unmount()

    // 聚焦下空正文→非空正文 & 非空→新正文 & 未聚焦外部变更
    const viewSync = render(<WikiEditor content={"# 第1章\n\n"} onSave={() => {}} immersiveWriting />)
    const taSync = queryTextarea(viewSync.container)
    taSync.focus()
    viewSync.rerender(<WikiEditor content={"# 第1章\n\n甲"} onSave={() => {}} immersiveWriting />)
    await act(async () => {
      await nextFrame()
    })
    expect(taSync.value).toBe("甲")

    taSync.focus()
    viewSync.rerender(<WikiEditor content={"# 第1章\n\n乙丙"} onSave={() => {}} immersiveWriting />)
    await act(async () => {
      await nextFrame()
    })
    expect(taSync.value).toBe("乙丙")

    taSync.blur()
    viewSync.rerender(<WikiEditor content={"# 第1章\n\n丁"} onSave={() => {}} immersiveWriting />)
    await act(async () => {
      await nextFrame()
    })
    expect(taSync.value).toBe("丁")
    viewSync.unmount()
  })

  it("选区浮动工具栏（above/below/禁用/Escape/scroll 合并/blur 保活与清除）与双链联想交互", async () => {
    const onSelectionAction = vi.fn<(action: ChapterSelectionAction, sel: unknown) => void>()
    mocks.storeState.project = { id: "p1", name: "测试书", path: "/book" }
    mocks.storeState.fileTree = [
      {
        name: "wiki",
        path: "/book/wiki",
        is_dir: true,
        children: [
          {
            name: "entities",
            path: "/book/wiki/entities",
            is_dir: true,
            children: [{ name: "林青玄.md", path: "/book/wiki/entities/林青玄.md", is_dir: false }],
          },
        ],
      },
    ]

    const { container, rerender, unmount } = render(
      <WikiEditor
        content={"# 第1章\n\nABCDEF   GHI"}
        onSave={() => {}}
        immersiveWriting
        onSelectionAction={onSelectionAction}
      />,
    )
    await act(async () => {
      await nextFrame()
    })

    const textarea = queryTextarea(container)
    textarea.focus()

    // 1. 靠顶位置 → placement="below"，同时覆盖 getTextareaMeasureMirror 创建与复用
    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue(makeDomRect({ top: 4, left: 200 }))
    textarea.setSelectionRange(0, 3)
    fireEvent.mouseUp(textarea)
    const toolbarBelow = container.querySelector("[data-selection-toolbar='true']") as HTMLElement
    expect(toolbarBelow).not.toBeNull()
    expect(toolbarBelow.getAttribute("data-placement")).toBe("below")

    // 2. 靠下位置 → placement="above"；触发两次 scroll 验证 rAF 合并并执行 refreshSelection
    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue(makeDomRect({ top: 300, left: 200 }))
    document.dispatchEvent(new Event("scroll", { bubbles: true }))
    document.dispatchEvent(new Event("scroll", { bubbles: true }))
    await act(async () => {
      await nextFrame()
    })
    const toolbarAbove = container.querySelector("[data-selection-toolbar='true']") as HTMLElement
    expect(toolbarAbove.getAttribute("data-placement")).toBe("above")

    // 按钮 onMouseDown + 点击 polish 与 de-ai
    const polishBtn = screen.getByText("AI润色")
    const deAiBtn = screen.getByText("去AI味")
    fireEvent.mouseDown(polishBtn)
    fireEvent.mouseDown(deAiBtn)
    fireEvent.click(polishBtn)
    expect(onSelectionAction).toHaveBeenCalledWith("polish", expect.objectContaining({ text: "ABC" }))

    textarea.setSelectionRange(0, 3)
    fireEvent.keyUp(textarea)
    fireEvent.click(screen.getByText("去AI味"))
    expect(onSelectionAction).toHaveBeenCalledWith("de-ai", expect.objectContaining({ text: "ABC" }))

    // 非 Escape 键不关闭；Escape 关闭
    textarea.setSelectionRange(0, 3)
    fireEvent.select(textarea)
    fireEvent.keyDown(window, { key: "a" })
    expect(container.querySelector("[data-selection-toolbar='true']")).not.toBeNull()
    fireEvent.keyDown(window, { key: "Escape" })
    expect(container.querySelector("[data-selection-toolbar='true']")).toBeNull()

    // 空白选区、零长选区均不弹出工具栏
    textarea.setSelectionRange(6, 8)
    fireEvent.mouseUp(textarea)
    expect(container.querySelector("[data-selection-toolbar='true']")).toBeNull()
    textarea.setSelectionRange(2, 2)
    fireEvent.mouseUp(textarea)
    expect(container.querySelector("[data-selection-toolbar='true']")).toBeNull()

    // blur 时若焦点仍在工具栏内保留；移出后清除（连续两次 blur 覆盖 clearTimeout 分支）
    textarea.setSelectionRange(0, 3)
    fireEvent.mouseUp(textarea)
    const activePolish = screen.getByText("AI润色") as HTMLButtonElement
    fireEvent.blur(textarea)
    fireEvent.blur(textarea)
    activePolish.focus()
    await flushMicrotasks()
    expect(screen.getByText("AI润色")).toBeInTheDocument()

    activePolish.blur()
    fireEvent.blur(textarea)
    await flushMicrotasks()
    expect(screen.queryByText("AI润色")).toBeNull()

    // 移除测量 mirror 并在无 onSelectionAction 时清空选择
    document.querySelector('[data-qmai-measure-mirror="true"]')?.remove()
    textarea.setSelectionRange(0, 3)
    fireEvent.mouseUp(textarea)
    expect(container.querySelector("[data-selection-toolbar='true']")).not.toBeNull()

    // 输入 [[ 触发 WikilinkAutocompletePopover，并按键选择插入
    setTextareaValue(textarea, "前文 [[林")
    textarea.selectionStart = textarea.value.length
    textarea.selectionEnd = textarea.value.length
    fireEvent.change(textarea, { target: { value: "前文 [[林" } })
    expect(screen.getByTestId("wikilink-autocomplete-popover")).toBeInTheDocument()
    fireEvent.keyDown(textarea, { key: "Enter" })
    expect(textarea.value).toContain("[[林青玄]]")

    // 无 onSelectionAction 路径
    rerender(<WikiEditor content={"# 第1章\n\nABCDEF"} onSave={() => {}} immersiveWriting />)
    textarea.setSelectionRange(0, 3)
    fireEvent.mouseUp(textarea)
    expect(container.querySelector("[data-selection-toolbar='true']")).toBeNull()

    // blur 排程定时器尚未触发时立即 unmount → 命中 useEffect 清理 blurTimerRef 分支
    fireEvent.blur(textarea)
    unmount()
  })

  it("highlightRequest、滚动容器 scrollTo/scrollTop 回退、内联审校定位、ResizeObserver 与无 ResizeObserver 清理", async () => {
    const onHighlightHandled = vi.fn()
    const origGetComputedStyle = window.getComputedStyle.bind(window)
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      if (el instanceof HTMLElement && el.className.includes("immersive-scroll-container")) {
        return { overflowY: "auto", lineHeight: "" } as CSSStyleDeclaration
      }
      const computed = origGetComputedStyle(el)
      return new Proxy(computed, {
        get(target, prop) {
          if (prop === "lineHeight") return ""
          return Reflect.get(target, prop)
        },
      })
    })

    // 自定义可触发的 ResizeObserver，覆盖同宽忽略、变宽重算、空 entries 三个分支
    let roCallback: ResizeObserverCallback | null = null
    const disconnectSpy = vi.fn()
    class ControlledRO {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb
      }
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = disconnectSpy
    }
    vi.stubGlobal("ResizeObserver", ControlledRO)

    const { container, rerender, unmount } = render(
      <WikiEditor
        content={"# 第1章\n\n他感到非常愤怒。\n第二段目标文本。"}
        onSave={() => {}}
        immersiveWriting
        highlightRequest={{ path: "/p/ch1.md", text: "目标文本", nonce: 1 }}
        onHighlightHandled={onHighlightHandled}
      />,
    )

    const scrollHost = container.querySelector(".immersive-scroll-container") as HTMLElement
    // 1. 有 scrollTo 时调用 scrollTo
    const scrollToSpy = vi.fn()
    ;(scrollHost as HTMLElement & { scrollTo?: unknown }).scrollTo = scrollToSpy
    await act(async () => {
      await nextFrame()
    })
    expect(onHighlightHandled).toHaveBeenCalledTimes(1)
    expect(scrollToSpy).toHaveBeenCalled()

    // 2. scrollHost 无 scrollTo 时退回 scrollTop 赋值（经内联审校边栏点击触发 locateHint）
    Object.defineProperty(scrollHost, "scrollTo", {
      value: undefined,
      configurable: true,
      writable: true,
    })
    fireEvent.click(screen.getByTestId("inline-hint-gutter-line-1"))

    // 3. ResizeObserver: 同宽忽略 -> 变宽重算 -> 空 entries 重算
    act(() => {
      roCallback?.(
        [{ contentRect: { width: 0 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      )
      roCallback?.(
        [{ contentRect: { width: 640 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      )
      roCallback?.([], {} as ResizeObserver)
    })
    await act(async () => {
      await nextFrame()
    })

    // 4. highlightRequest 空白/未命中/null 分支
    rerender(
      <WikiEditor
        content={"# 第1章\n\n他感到非常愤怒。\n第二段目标文本。"}
        onSave={() => {}}
        immersiveWriting
        highlightRequest={{ path: "/p/ch1.md", text: "   ", nonce: 2 }}
        onHighlightHandled={onHighlightHandled}
      />,
    )
    rerender(
      <WikiEditor
        content={"# 第1章\n\n他感到非常愤怒。\n第二段目标文本。"}
        onSave={() => {}}
        immersiveWriting
        highlightRequest={{ path: "/p/ch1.md", text: "完全不存在", nonce: 3 }}
        onHighlightHandled={onHighlightHandled}
      />,
    )
    expect(onHighlightHandled).toHaveBeenCalledTimes(3)

    // 5. 无滚动容器时走 textarea.scrollTop 赋值路径
    vi.restoreAllMocks()
    rerender(
      <WikiEditor
        content={"# 第1章\n\n他感到非常愤怒。\n第二段目标文本。"}
        onSave={() => {}}
        immersiveWriting
        highlightRequest={{ path: "/p/ch1.md", text: "目标文本", nonce: 4 }}
        onHighlightHandled={onHighlightHandled}
      />,
    )
    await act(async () => {
      await nextFrame()
    })
    expect(onHighlightHandled).toHaveBeenCalledTimes(4)

    unmount()
    expect(disconnectSpy).toHaveBeenCalled()

    // 6. 无 ResizeObserver 时走 window resize 兜底，且未决 rAF 在卸载时正确取消
    const origRO = (globalThis as Record<string, unknown>).ResizeObserver
    delete (globalThis as Record<string, unknown>).ResizeObserver
    try {
      const noRoView = render(
        <WikiEditor content={"# 第1章\n\n正文"} onSave={() => {}} immersiveWriting />,
      )
      window.dispatchEvent(new Event("resize"))
      window.dispatchEvent(new Event("resize"))
      noRoView.unmount()
    } finally {
      ;(globalThis as Record<string, unknown>).ResizeObserver = origRO
    }
  })
})
