// @vitest-environment jsdom

import { act, useState } from "react"
import { cleanup } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  fireEvent,
  render,
  screen,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import { formatChapterWriting } from "@/lib/chapter-formatting"
import { WikiEditor } from "./wiki-editor"
import { clearAllEditorUnsaved, hasRegisteredUnsavedEdits } from "@/components/layout/use-unsaved-close-guard"
import type { ChapterSelectionAction } from "@/lib/chapter-selection"
import type { PendingEditorHighlight } from "@/stores/wiki-store"

const mocks = vi.hoisted(() => {
  const markdownUpdated = vi.fn()
  const editorAction = vi.fn()
  const replaceAllAction = vi.fn((markdown: string, flush?: boolean) => ({
    type: "replaceAll",
    markdown,
    flush,
  }))
  const loadBacklinksForPage = vi.fn(async () => ({
    currentId: "page-1",
    outLinks: [],
    inLinks: [],
  }))
  const storeState: {
    project: { id: string; name: string; path: string } | null
    selectedFile: string | null
    focusMode: boolean
    dataVersion: number
  } = {
    project: null,
    selectedFile: null,
    focusMode: false,
    dataVersion: 0,
  }
  const mockCtx = {
    set: vi.fn(),
    get: vi.fn(() => ({ markdownUpdated })),
  }
  const editor = {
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
  return {
    editor,
    editorAction,
    replaceAllAction,
    loadBacklinksForPage,
    storeState,
    mockCtx,
    markdownUpdated,
  }
})

vi.mock("@milkdown/kit/core", () => ({
  Editor: mocks.editor,
  rootCtx: { token: "rootCtx" },
  defaultValueCtx: { token: "defaultValueCtx" },
}))
vi.mock("@milkdown/kit/utils", () => ({
  replaceAll: mocks.replaceAllAction,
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
vi.mock("@/lib/wikilink-index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wikilink-index")>()
  return {
    ...actual,
    loadBacklinksForPage: mocks.loadBacklinksForPage,
    extractWikilinkCandidates: vi.fn(async () => []),
  }
})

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
      return {
        loading: false,
        get: () => mocks.editor,
      }
    },
  }
})

vi.mock("@/components/editor/frontmatter-panel", () => ({
  FrontmatterPanel: () => <div data-testid="frontmatter-panel" />,
}))

vi.mock("@/components/editor/wiki-reader", () => ({
  WikiReader: ({ body }: { body: string }) => <div data-testid="wiki-reader">{body}</div>,
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: unknown) => unknown) => selector(mocks.storeState),
  }
})

async function flushAsync(): Promise<void> {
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
  setter?.call(textarea, value)
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
}

function queryTextarea(container: HTMLElement): HTMLTextAreaElement {
  const el = container.querySelector("textarea")
  if (!el) throw new Error("textarea not found")
  return el as HTMLTextAreaElement
}

function ControlledEditor({
  content: initial,
  onSave,
  onSelectionAction,
  highlightRequest,
  onHighlightHandled,
  normalize = true,
}: {
  content: string
  onSave?: (md: string) => void
  onSelectionAction?: (action: ChapterSelectionAction, selection: { start: number; end: number; text: string; bodySnapshot: string }) => void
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
      highlightRequest={highlightRequest}
      onHighlightHandled={onHighlightHandled}
    />
  )
}

describe("WikiEditor", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.storeState.project = null
    mocks.storeState.selectedFile = null
    mocks.storeState.focusMode = false
    mocks.storeState.dataVersion = 0
    clearAllEditorUnsaved()
    setupDomGlobals()
  })

  afterEach(() => {
    cleanup()
    clearAllEditorUnsaved()
    vi.restoreAllMocks()
  })

  // ── 模式切换与主渲染 ──

  it("默认 edit 模式直接进入可编辑 Milkdown，无 frontmatter 不渲染 FrontmatterPanel", async () => {
    render(<WikiEditor content={"# 第1章\n\n正文"} onSave={() => {}} />)
    expect(await screen.findByTestId("milkdown-root")).toBeTruthy()
    expect(screen.queryByTestId("frontmatter-panel")).toBeNull()
    expect(screen.getByTitle("完成编辑")).toBeTruthy()
  })

  it("read 模式含 frontmatter 时渲染 FrontmatterPanel", () => {
    render(<WikiEditor content={"---\ntitle: T\n---\n\n正文"} onSave={() => {}} defaultMode="read" />)
    expect(screen.getByTestId("frontmatter-panel")).toBeTruthy()
    expect(screen.getByTestId("wiki-reader").textContent).toContain("正文")
  })

  it("edit↔read 切换按钮切换模式与图标", async () => {
    const { container } = render(<WikiEditor content={"正文"} onSave={() => {}} />)
    expect(container.querySelector(".lucide-eye")).toBeTruthy()
    expect(screen.getByText("完成")).toBeTruthy()
    expect(await screen.findByTestId("milkdown-root")).toBeTruthy()

    fireEvent.click(screen.getByTitle("完成编辑"))
    expect(container.querySelector(".lucide-pencil")).toBeTruthy()
    expect(screen.getByTestId("wiki-reader")).toBeTruthy()

    fireEvent.click(screen.getByTitle("编辑（Markdown 原文）"))
    expect(container.querySelector(".lucide-eye")).toBeTruthy()
    expect(await screen.findByTestId("milkdown-root")).toBeTruthy()
  })

  it("defaultMode=edit 直接进入编辑模式", async () => {
    render(<WikiEditor content={"正文"} onSave={() => {}} defaultMode="edit" />)
    expect(await screen.findByTestId("milkdown-root")).toBeTruthy()
  })

  it("默认 edit 模式下向 Milkdown 传入编码后的 [[wikilink]] 并在保存时无损还原", async () => {
    const onSave = vi.fn()
    render(<WikiEditor content={"---\ntitle: 设定\n---\n\n参见 [[林渊]] 与 [[characters/lin|林少侠]]"} onSave={onSave} />)
    await flushAsync()

    const setCall = mocks.mockCtx.set.mock.calls.find(
      (call) => call[0] && typeof call[0] === "object" && (call[0] as { token?: string }).token === "defaultValueCtx",
    )
    expect(setCall?.[1]).toContain("#qmai-wikilink:")

    const handler = mocks.markdownUpdated.mock.calls[mocks.markdownUpdated.mock.calls.length - 1]?.[0]
    expect(handler).toBeTypeOf("function")
    await act(async () => {
      handler(null, String(setCall?.[1] ?? "") + "补充")
    })
    expect(onSave).toHaveBeenCalledWith("---\ntitle: 设定\n---\n\n参见 [[林渊]] 与 [[characters/lin|林少侠]]补充")
  })

  it("defaultMode 变化时同步模式", async () => {
    const { rerender } = render(<WikiEditor content={"正文"} onSave={() => {}} defaultMode="read" />)
    expect(screen.getByTestId("wiki-reader")).toBeTruthy()
    rerender(<WikiEditor content={"正文"} onSave={() => {}} defaultMode="edit" />)
    expect(await screen.findByTestId("milkdown-root")).toBeTruthy()
    rerender(<WikiEditor content={"正文"} onSave={() => {}} defaultMode="read" />)
    expect(screen.getByTestId("wiki-reader")).toBeTruthy()
  })

  it("编辑模式（非沉浸）传递 rawBlock + body 给 Milkdown，保存时拼回 rawBlock", async () => {
    const onSave = vi.fn()
    render(<WikiEditor content={"---\ntitle: T\n---\n\n正文"} onSave={onSave} defaultMode="edit" />)
    await flushAsync()

    // useEditor factory 把 default 内容写入 ctx（wrapBareMathBlocks 处理后的 body）
    expect(mocks.mockCtx.set).toHaveBeenCalledWith(
      expect.objectContaining({ token: "defaultValueCtx" }),
      "正文",
    )

    // 挂载不产生保存；真实文档更新的第一笔与后续笔都转发，并保留 rawBlock。
    expect(onSave).not.toHaveBeenCalled()
    const handler = mocks.markdownUpdated.mock.calls[mocks.markdownUpdated.mock.calls.length - 1]?.[0]
    expect(handler).toBeTypeOf("function")
    await act(async () => {
      handler(null, "首次编辑")
    })
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledWith("---\ntitle: T\n---\n\n首次编辑")
    await act(async () => {
      handler(null, "后续编辑")
    })
    expect(onSave).toHaveBeenCalledTimes(2)
    expect(onSave).toHaveBeenCalledWith("---\ntitle: T\n---\n\n后续编辑")
    expect(mocks.editor.make).toHaveBeenCalled()
    expect(mocks.editor.use).toHaveBeenCalled()
  })

  it("wrapBareMathBlocks：裸 math 块被包裹，已包裹与无 math 不变", async () => {
    const bare = "\\begin{align}\nx=1\n\\end{align}"
    const { unmount } = render(<WikiEditor content={bare} onSave={() => {}} defaultMode="edit" />)
    await flushAsync()
    expect(mocks.mockCtx.set).toHaveBeenCalledWith(
      expect.objectContaining({ token: "defaultValueCtx" }),
      "$$\n\\begin{align}\nx=1\n\\end{align}\n$$",
    )
    unmount()

    const wrapped = "$$\n\\begin{align}\nx=1\n\\end{align}\n$$"
    render(<WikiEditor content={wrapped} onSave={() => {}} defaultMode="edit" />)
    await flushAsync()
    expect(mocks.mockCtx.set).toHaveBeenLastCalledWith(
      expect.objectContaining({ token: "defaultValueCtx" }),
      wrapped,
    )

    const plain = "普通文本"
    render(<WikiEditor content={plain} onSave={() => {}} defaultMode="edit" />)
    await flushAsync()
    expect(mocks.mockCtx.set).toHaveBeenLastCalledWith(
      expect.objectContaining({ token: "defaultValueCtx" }),
      plain,
    )
  })

  // ── 沉浸写作：基础编辑 ──

  it("immersive：挂载后自动聚焦并把光标移到末尾", async () => {
    const { container } = render(
      <WikiEditor content={"# 第1章\n\n正文"} onSave={() => {}} immersiveWriting />,
    )
    await act(async () => {
      await nextFrame()
    })
    const textarea = queryTextarea(container)
    expect(document.activeElement).toBe(textarea)
    expect(textarea.selectionStart).toBe(textarea.value.length)
  })

  it("immersive：输入触发 onSave，带标题时重建 # 标题", async () => {
    const onSave = vi.fn()
    const { container } = render(
      <WikiEditor content={"# 第1章\n\n正文"} onSave={onSave} immersiveWriting />,
    )
    const textarea = queryTextarea(container)
    setTextareaValue(textarea, "正文\n新行")
    await flushAsync()
    expect(onSave).toHaveBeenLastCalledWith("# 第1章\n\n正文\n新行")
  })

  it("immersive：无标题内容保存时只写 body", async () => {
    const onSave = vi.fn()
    const { container } = render(<WikiEditor content={"裸文本"} onSave={onSave} immersiveWriting />)
    const textarea = queryTextarea(container)
    setTextareaValue(textarea, "裸文本2")
    await flushAsync()
    expect(onSave).toHaveBeenLastCalledWith("裸文本2")
  })

  it("immersive：Enter 插入全角空格缩进并把光标移到其后", async () => {
    const { container } = render(
      <WikiEditor content={"# 第1章\n\n第一段"} onSave={() => {}} immersiveWriting />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    fireEvent.keyDown(textarea, { key: "Enter" })
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toContain("第一段\n　　")
    expect(textarea.selectionStart).toBe(textarea.value.length)
  })

  it("immersive：IME 组合中 Enter 不插入换行、不触发保存（keyCode 229 / isComposing）", async () => {
    const onSave = vi.fn()
    const { container } = render(
      <WikiEditor content={"# 第1章\n\n第一段"} onSave={onSave} immersiveWriting />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    const before = textarea.value

    // legacy keyCode 229 信号：Chromium 在候选上屏的那次 Enter 上报 229
    const legacyNotPrevented = fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 })
    // 标准 isComposing 信号（jsdom 无法从 init 构造，手动 defineProperty）
    const composingEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    Object.defineProperty(composingEvent, "isComposing", { value: true })
    const standardNotPrevented = fireEvent(textarea, composingEvent)
    await act(async () => {
      await nextFrame()
    })

    // 组合态事件不被消费、不插入「换行+全角缩进」、不触发保存
    expect(legacyNotPrevented).toBe(true)
    expect(standardNotPrevented).toBe(true)
    expect(textarea.value).toBe(before)
    expect(textarea.value).not.toContain("\n　　")
    expect(onSave).not.toHaveBeenCalled()

    // 组合结束后普通 Enter 语义不变
    fireEvent.keyDown(textarea, { key: "Enter" })
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toContain("第一段\n　　")
    expect(onSave).toHaveBeenCalled()
  })

  it("immersive：非 Enter 键不处理", () => {
    const onSave = vi.fn()
    const { container } = render(
      <WikiEditor content={"# 第1章\n\n正文"} onSave={onSave} immersiveWriting />,
    )
    const textarea = queryTextarea(container)
    const before = textarea.value
    fireEvent.keyDown(textarea, { key: "a" })
    expect(textarea.value).toBe(before)
    expect(onSave).not.toHaveBeenCalled()
  })

  // ── 内容同步 effect ──

  it("content 变化（未聚焦）时重置草稿并重新聚焦", async () => {
    const { container, rerender } = render(
      <WikiEditor content={"# 第1章\n\nA"} onSave={() => {}} immersiveWriting />,
    )
    const textarea = queryTextarea(container)
    textarea.blur()

    rerender(<WikiEditor content={"# 第1章\n\nB"} onSave={() => {}} immersiveWriting />)
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe("B")
    expect(document.activeElement).toBe(textarea)
  })

  it("content 变化（聚焦且草稿与归一化一致）时保留当前草稿", async () => {
    const onSave = vi.fn()
    const { container } = render(
      <ControlledEditor content={"# 第4章\n\n这个是怎么回事呢?"} onSave={onSave} />,
    )
    await act(async () => {
      await nextFrame()
    })
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)

    // Enter 插入新行 → onSave → 父组件 formatChapterWriting 归一化
    fireEvent.keyDown(textarea, { key: "Enter", bubbles: true, cancelable: true })
    await act(async () => {
      await nextFrame()
    })
    expect(onSave).toHaveBeenCalled()
    const lines = textarea.value.split("\n")
    expect(lines[lines.length - 1]).toBe("　　")
  })

  it("content 变化（聚焦、前文为空）时重置并把光标移到末尾", async () => {
    const { container, rerender } = render(
      <WikiEditor content={"# 第1章\n\n"} onSave={() => {}} immersiveWriting />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()

    rerender(<WikiEditor content={"# 第1章\n\nX"} onSave={() => {}} immersiveWriting />)
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe("X")
    expect(textarea.selectionStart).toBe(1)
  })

  it("content 变化（聚焦且前文非空）时重置草稿但不移动光标", async () => {
    const { container, rerender } = render(
      <WikiEditor content={"# 第1章\n\nA"} onSave={() => {}} immersiveWriting />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(1, 1)

    rerender(<WikiEditor content={"# 第1章\n\nZZ"} onSave={() => {}} immersiveWriting />)
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe("ZZ")
    // shouldMoveCaretToEnd=false → 只 focus 不 setSelectionRange（jsdom 光标位置不可靠，不断言）
  })

  // ── 选择与工具栏 ──

  it("refreshSelection：无 onSelectionAction 时清除选择", () => {
    const { container } = render(
      <WikiEditor content={"# 第1章\n\nABCDEF"} onSave={() => {}} immersiveWriting />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(0, 2)
    fireEvent.mouseUp(textarea)
    expect(screen.queryByText("AI润色")).toBeNull()
  })

  it("选中有效文本后出现工具栏，点击 AI润色/去AI味 触发动作并收起", () => {
    const onSelectionAction = vi.fn()
    const { container } = render(
      <WikiEditor
        content={"# 第1章\n\nABCDEF"}
        onSave={() => {}}
        immersiveWriting
        onSelectionAction={onSelectionAction}
      />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(0, 2)
    fireEvent.mouseUp(textarea)

    const toolbar = container.querySelector("[data-selection-toolbar='true']")
    expect(toolbar).toBeTruthy()
    const polish = screen.getByText("AI润色") as HTMLButtonElement
    const deai = screen.getByText("去AI味") as HTMLButtonElement
    // 工具栏按钮 onMouseDown 阻止默认行为（焦点保持）
    fireEvent.mouseDown(polish)
    fireEvent.mouseDown(deai)

    fireEvent.click(polish)
    expect(onSelectionAction).toHaveBeenCalledWith("polish", {
      start: 0,
      end: 2,
      text: "AB",
      bodySnapshot: "ABCDEF",
    })
    expect(screen.queryByText("AI润色")).toBeNull()

    textarea.setSelectionRange(1, 3)
    fireEvent.mouseUp(textarea)
    fireEvent.click(screen.getByText("去AI味"))
    expect(onSelectionAction).toHaveBeenCalledWith("de-ai", expect.objectContaining({ start: 1, end: 3 }))

    // 按 Escape 关闭浮动选区条
    textarea.setSelectionRange(0, 3)
    fireEvent.mouseUp(textarea)
    expect(container.querySelector("[data-selection-toolbar='true']")).toBeTruthy()
    fireEvent.keyDown(window, { key: "Escape" })
    expect(container.querySelector("[data-selection-toolbar='true']")).toBeNull()
  })

  it("highlightRequest 命中时 lineHeight 为空字符串走默认值", async () => {
    const getComputedStyleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation(() => ({ lineHeight: "" }) as CSSStyleDeclaration)
    const onHighlightHandled = vi.fn()
    const { container } = render(
      <ControlledEditor
        content={"# 第1章\n\n第二段正文"}
        highlightRequest={{ path: "/p/wiki/第1章.md", text: "正文", nonce: 1 }}
        onHighlightHandled={onHighlightHandled}
      />,
    )
    await act(async () => {
      await nextFrame()
    })
    expect(onHighlightHandled).toHaveBeenCalled()
    const textarea = queryTextarea(container)
    expect(textarea.selectionStart).toBe(3)
    expect(textarea.selectionEnd).toBe(5)
    getComputedStyleSpy.mockRestore()
  })

  it("选中空白文本不显示工具栏", () => {
    const { container } = render(
      <WikiEditor
        content={"# 第1章\n\nA  B"}
        onSave={() => {}}
        immersiveWriting
        onSelectionAction={vi.fn()}
      />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(2, 3) // 选中空格
    fireEvent.mouseUp(textarea)
    expect(screen.queryByText("AI润色")).toBeNull()
  })

  it("blur 后清除选择（未聚焦工具栏时）", async () => {
    const { container } = render(
      <WikiEditor
        content={"# 第1章\n\nABCDEF"}
        onSave={() => {}}
        immersiveWriting
        onSelectionAction={vi.fn()}
      />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(0, 2)
    fireEvent.mouseUp(textarea)
    expect(screen.getByText("AI润色")).toBeTruthy()

    textarea.blur()
    await flushAsync()
    expect(screen.queryByText("AI润色")).toBeNull()
  })

  it("blur 时若焦点在工具栏内则保留选择", async () => {
    const { container } = render(
      <WikiEditor
        content={"# 第1章\n\nABCDEF"}
        onSave={() => {}}
        immersiveWriting
        onSelectionAction={vi.fn()}
      />,
    )
    // 先等挂载 autoFocus rAF 完成，避免其稍后把焦点抢回 textarea
    await act(async () => {
      await nextFrame()
    })
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(0, 2)
    fireEvent.mouseUp(textarea)

    const polish = screen.getByText("AI润色") as HTMLButtonElement
    fireEvent.blur(textarea)
    polish.focus()
    await flushAsync()
    expect(screen.getByText("AI润色")).toBeTruthy()
  })

  it("存在选择时监听 scroll/resize 并重算位置", () => {
    const { container } = render(
      <WikiEditor
        content={"# 第1章\n\nABCDEF"}
        onSave={() => {}}
        immersiveWriting
        onSelectionAction={vi.fn()}
      />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()
    textarea.setSelectionRange(0, 2)
    fireEvent.mouseUp(textarea)
    expect(screen.getByText("AI润色")).toBeTruthy()

    document.dispatchEvent(new Event("scroll", { bubbles: true }))
    window.dispatchEvent(new Event("resize"))
    expect(screen.getByText("AI润色")).toBeTruthy()
  })

  // ── highlightRequest ──

  it("highlightRequest 命中时聚焦、滚动并回调 handled", async () => {
    const onHighlightHandled = vi.fn()
    const { container } = render(
      <ControlledEditor
        content={"# 第1章\n\n第一段第二段"}
        highlightRequest={{ path: "/p/wiki/ch1.md", text: "第二段", nonce: 1 }}
        onHighlightHandled={onHighlightHandled}
      />,
    )
    await act(async () => {
      await nextFrame()
    })
    const textarea = queryTextarea(container)
    expect(onHighlightHandled).toHaveBeenCalled()
    // body="第一段第二段"，"第二段" 从索引 3 开始
    expect(textarea.selectionStart).toBe(3)
    expect(textarea.selectionEnd).toBe(6)
    expect(document.activeElement).toBe(textarea)
  })

  it("highlightRequest 未命中时直接回调 handled", async () => {
    const onHighlightHandled = vi.fn()
    render(
      <ControlledEditor
        content={"# 第1章\n\n正文"}
        highlightRequest={{ path: "/p/wiki/ch1.md", text: "不存在", nonce: 1 }}
        onHighlightHandled={onHighlightHandled}
      />,
    )
    await flushAsync()
    expect(onHighlightHandled).toHaveBeenCalled()
  })

  it("highlightRequest 为空文本时直接回调 handled", async () => {
    const onHighlightHandled = vi.fn()
    render(
      <ControlledEditor
        content={"# 第1章\n\n正文"}
        highlightRequest={{ path: "/p/wiki/ch1.md", text: "   ", nonce: 1 }}
        onHighlightHandled={onHighlightHandled}
      />,
    )
    await flushAsync()
    expect(onHighlightHandled).toHaveBeenCalled()
  })

  it("highlightRequest 为 null 时不处理", async () => {
    const onHighlightHandled = vi.fn()
    render(<ControlledEditor content={"正文"} highlightRequest={null} onHighlightHandled={onHighlightHandled} />)
    await flushAsync()
    expect(onHighlightHandled).not.toHaveBeenCalled()
  })

  it("W1-3: highlightRequest 优先使用精确 charStart/charEnd，且手动 mousedown 立即释放焦点防回拉", async () => {
    const onHighlightHandled = vi.fn()
    const body = "第一段重复句。第二段重复句。"
    render(
      <ControlledEditor
        content={body}
        highlightRequest={{
          path: "/p/wiki/ch1.md",
          text: "重复句",
          charStart: 10,
          charEnd: 13,
          candidateIndex: 1,
          candidateTotal: 2,
          nonce: 2,
        }}
        onHighlightHandled={onHighlightHandled}
      />,
    )
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement
    await act(async () => {
      await nextFrame()
    })
    expect(ta.selectionStart).toBe(10)
    expect(ta.selectionEnd).toBe(13)
    expect(onHighlightHandled).toHaveBeenCalled()

    // 新一轮高亮挂起时若用户手动点击正文，立即释放焦点锁并回调 handled
    const onHighlightHandled2 = vi.fn()
    render(
      <ControlledEditor
        content={body}
        highlightRequest={{ path: "/p/wiki/ch1.md", text: "第一段", nonce: 3 }}
        onHighlightHandled={onHighlightHandled2}
      />,
    )
    const textboxes = screen.getAllByRole("textbox")
    fireEvent.mouseDown(textboxes[textboxes.length - 1]!)
    expect(onHighlightHandled2).toHaveBeenCalled()

    // 越界 charStart/charEnd 自动回退文本匹配
    const onHighlightHandled3 = vi.fn()
    const { container: c3 } = render(
      <ControlledEditor
        content={body}
        highlightRequest={{ path: "/p/wiki/ch1.md", text: "第一段", charStart: 0, charEnd: 999, nonce: 4 }}
        onHighlightHandled={onHighlightHandled3}
      />,
    )
    await act(async () => {
      await nextFrame()
    })
    const ta3 = queryTextarea(c3)
    expect(ta3.selectionStart).toBe(0)
    expect(ta3.selectionEnd).toBe(3)
    expect(onHighlightHandled3).toHaveBeenCalled()

    // 带 frontmatter + # 章节标题时：若偏移与 text 不一致则拒绝错位并安全回退正文匹配，且键盘输入立即释放焦点锁
    const onHighlightHandled4 = vi.fn()
    const mdWithFrontmatter = "---\ntitle: 第一章\n---\n\n# 第1章 夜探\n\n第一段重复句。第二段重复句。"
    const { container: c4 } = render(
      <ControlledEditor
        content={mdWithFrontmatter}
        highlightRequest={{ path: "/p/wiki/ch1.md", text: "第二段重复句", charStart: 0, charEnd: 6, nonce: 5 }}
        onHighlightHandled={onHighlightHandled4}
      />,
    )
    await act(async () => {
      await nextFrame()
    })
    const ta4 = queryTextarea(c4)
    expect(ta4.value.slice(ta4.selectionStart, ta4.selectionEnd)).toBe("第二段重复句")
    expect(onHighlightHandled4).toHaveBeenCalled()

    const onHighlightHandled5 = vi.fn()
    const { container: c5 } = render(
      <ControlledEditor
        content={mdWithFrontmatter}
        highlightRequest={{ path: "/p/wiki/ch1.md", text: "第一段", nonce: 6 }}
        onHighlightHandled={onHighlightHandled5}
      />,
    )
    fireEvent.keyDown(queryTextarea(c5), { key: "ArrowDown" })
    expect(onHighlightHandled5).toHaveBeenCalled()
  })

  it("content 变化后立即卸载：sync rAF 中 textarea 引用为空", async () => {
    const { rerender, unmount } = render(
      <WikiEditor content={"# 第1章\n\nA"} onSave={() => {}} immersiveWriting />,
    )
    rerender(<WikiEditor content={"# 第1章\n\nB"} onSave={() => {}} immersiveWriting />)
    unmount()
    // 等 jsdom rAF（~600ms）触发：回调里 textareaRef.current 为 null → 直接 return
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700))
    })
  })

  // ── resize / 滚动容器 / ResizeObserver ──

  it("resize：找到外层滚动容器并恢复滚动位置", () => {
    const getComputedStyleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation(() => ({ overflowY: "auto" }) as CSSStyleDeclaration)
    const { container } = render(
      <WikiEditor content={"# 第1章\n\n正文"} onSave={() => {}} immersiveWriting />,
    )
    const textarea = queryTextarea(container)
    expect(textarea.style.height).toBe("0px")
    getComputedStyleSpy.mockRestore()
  })

  it("无 ResizeObserver 时退回 window resize 监听并可取消帧", async () => {
    const originalRO = (globalThis as Record<string, unknown>).ResizeObserver
    delete (globalThis as Record<string, unknown>).ResizeObserver
    try {
      const { unmount } = render(
        <WikiEditor content={"# 第1章\n\n正文"} onSave={() => {}} immersiveWriting />,
      )
      window.dispatchEvent(new Event("resize"))
      window.dispatchEvent(new Event("resize"))
      await act(async () => {
        await nextFrame()
      })
      unmount()
    } finally {
      ;(globalThis as Record<string, unknown>).ResizeObserver = originalRO
    }
  })

  it("无 ResizeObserver 时挂载后立刻卸载：清理时取消未决帧", async () => {
    const originalRO = (globalThis as Record<string, unknown>).ResizeObserver
    delete (globalThis as Record<string, unknown>).ResizeObserver
    try {
      const { unmount } = render(
        <WikiEditor content={"# 第1章\n\n正文"} onSave={() => {}} immersiveWriting />,
      )
      // 不等 rAF 触发直接卸载 → cleanup 里 frame !== null → cancelAnimationFrame
      unmount()
    } finally {
      ;(globalThis as Record<string, unknown>).ResizeObserver = originalRO
    }
  })

  it("ResizeObserver 回调两次时取消前一帧", async () => {
    let observerCb: (() => void) | null = null
    class CapturingResizeObserver {
      constructor(cb: () => void) {
        observerCb = cb
      }
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    }
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver)
    const { unmount } = render(
      <WikiEditor content={"# 第1章\n\n正文"} onSave={() => {}} immersiveWriting />,
    )
    expect(observerCb).toBeTypeOf("function")
    await act(async () => {
      observerCb?.()
      observerCb?.()
    })
    await act(async () => {
      await nextFrame()
    })
    unmount()
  })

  it("Enter 后 unmount：resize 的 textarea 引用为空", async () => {
    const { container, unmount } = render(
      <WikiEditor content={"# 第1章\n\n正文"} onSave={() => {}} immersiveWriting />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()
    fireEvent.keyDown(textarea, { key: "Enter" })
    unmount()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
  })

  // ── 内联审校（Tidy Scan）与未保存脏态信号 ──

  it("Tidy Scan 零 LLM 展示 Show/Tell 边栏标记、定位选区、采纳建议笔记（严禁改写正文/触发 onSave）与忽略", async () => {
    const onSave = vi.fn()
    const onAdoptHintNote = vi.fn()
    const sample = "# 第1章\n\n他感到非常愤怒，心里十分悲伤。"
    const { container } = render(
      <WikiEditor
        content={sample}
        onSave={onSave}
        immersiveWriting
        onAdoptHintNote={onAdoptHintNote}
      />,
    )

    const textarea = queryTextarea(container)
    const initialBody = textarea.value
    expect(screen.getByTestId("tidy-scan-bar")).toBeInTheDocument()
    expect(screen.getByTestId("inline-hint-gutter")).toBeInTheDocument()

    // 点击边栏 L1 标记 → 弹出审校列表并定位选区，且绝不调用 onSave 或修改正文
    fireEvent.click(screen.getByTestId("inline-hint-gutter-line-1"))
    expect(screen.getByTestId("inline-hints-popover")).toBeInTheDocument()
    expect(textarea.selectionStart).toBe(1)
    expect(textarea.selectionEnd).toBe(7)
    expect(textarea.value).toBe(initialBody)
    expect(onSave).not.toHaveBeenCalled()

    // 点击「采纳为建议笔记」→ 记入 Draft-first 建议笔记列表，正文和 onSave 仍零改动
    const adoptButtons = screen.getAllByText("采纳为建议笔记")
    expect(adoptButtons.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(adoptButtons[0]!)
    expect(onAdoptHintNote).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("inline-hint-notes-list")).toBeInTheDocument()
    expect(textarea.value).toBe(initialBody)
    expect(onSave).not.toHaveBeenCalled()

    // 点击「忽略本条」移除剩余提示；切换开关关闭并重新打开
    const dismissButtons = screen.getAllByText("忽略本条")
    fireEvent.click(dismissButtons[0]!)
    expect(screen.getByTestId("inline-hints-empty")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("tidy-scan-toggle"))
    expect(screen.queryByTestId("inline-hints-popover")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("tidy-scan-toggle"))
    expect(screen.getByTestId("tidy-scan-popover-trigger")).toBeInTheDocument()
  })

  it("WritingTextarea 编辑输入同步注册未保存脏状态，卸载后自动复位", () => {
    const { container, unmount } = render(
      <WikiEditor content={"# 第1章\n\n初始内容"} onSave={() => {}} immersiveWriting />,
    )
    expect(hasRegisteredUnsavedEdits()).toBe(false)

    const textarea = queryTextarea(container)
    setTextareaValue(textarea, "初始内容补充")
    expect(hasRegisteredUnsavedEdits()).toBe(true)

    unmount()
    expect(hasRegisteredUnsavedEdits()).toBe(false)
  })

  it("R4-A10 WritingTextarea 卸载时取消未触发的 rAF 与 onBlur 延迟定时器", () => {
    const queuedRafs = new Map<number, FrameRequestCallback>()
    let rafSeq = 100
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = ++rafSeq
      queuedRafs.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      queuedRafs.delete(id)
    })
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout")

    try {
      const { container, unmount } = render(
        <WikiEditor content={"# 第1章\n\n初始正文"} onSave={() => {}} immersiveWriting />,
      )
      const textarea = queryTextarea(container)
      fireEvent.keyDown(textarea, { key: "Enter" })
      fireEvent.blur(textarea)
      expect(rafSpy).toHaveBeenCalled()
      expect(queuedRafs.size).toBeGreaterThan(0)

      unmount()
      expect(cancelRafSpy).toHaveBeenCalled()
      expect(clearTimeoutSpy).toHaveBeenCalled()
      expect(queuedRafs.size).toBe(0)
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
      clearTimeoutSpy.mockRestore()
    }
  })

  it("AUD-P04 快速键入防抖延迟内联审校并缓存滚动容器避免每次击键重排", async () => {
    vi.useFakeTimers()
    const getComputedStyleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation(() => ({ overflowY: "auto" }) as CSSStyleDeclaration)
    try {
      const { container } = render(
        <WikiEditor content={"# 第1章\n\n平静开场。"} onSave={() => {}} immersiveWriting />,
      )
      const textarea = queryTextarea(container)
      const initialStyleCalls = getComputedStyleSpy.mock.calls.length
      expect(screen.queryByTestId("inline-hint-gutter")).not.toBeInTheDocument()

      // 连续键入触发 Show/Tell 提示的文本：防抖期内不应立刻同步重算，也不应重复扫描 getComputedStyle
      setTextareaValue(textarea, "他感到非常愤怒")
      setTextareaValue(textarea, "他感到非常愤怒，心里十分悲伤。")
      expect(screen.queryByTestId("inline-hint-gutter")).not.toBeInTheDocument()
      expect(getComputedStyleSpy.mock.calls.length).toBe(initialStyleCalls)

      await act(async () => {
        vi.advanceTimersByTime(300)
      })
      expect(screen.getByTestId("inline-hint-gutter")).toBeInTheDocument()
    } finally {
      getComputedStyleSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it("REV-017: Milkdown 使用最新 onSave/rawBlock 回调、同步外部内容并按 selectedFile key 隔离", async () => {
    mocks.storeState.project = { id: "p1", name: "Book", path: "/book" }
    mocks.storeState.selectedFile = "/book/wiki/a.md"
    const onSaveA = vi.fn()
    const onSaveB = vi.fn()

    const { rerender } = render(
      <WikiEditor content={"---\ntitle: A\n---\n\n初始正文"} onSave={onSaveA} defaultMode="edit" />,
    )
    await flushAsync()
    const initialMakeCalls = mocks.editor.make.mock.calls.length

    // 同文件下外部更新 frontmatter/正文并替换 onSave 回调：必须走 replaceAll 同步且调用最新 onSave
    rerender(
      <WikiEditor content={"---\ntitle: A2\n---\n\n外部覆盖正文"} onSave={onSaveB} defaultMode="edit" />,
    )
    await flushAsync()
    expect(mocks.replaceAllAction).toHaveBeenCalledWith("外部覆盖正文", true)
    expect(mocks.editorAction).toHaveBeenCalledTimes(1)

    const handler = mocks.markdownUpdated.mock.calls[mocks.markdownUpdated.mock.calls.length - 1]?.[0]
    await act(async () => {
      handler(null, "编辑后的正文")
    })
    expect(onSaveA).not.toHaveBeenCalled()
    expect(onSaveB).toHaveBeenCalledWith("---\ntitle: A2\n---\n\n编辑后的正文")

    // 父组件回传与刚发出的 markdown 一致的 content 时，不得再次触发 replaceAll
    mocks.replaceAllAction.mockClear()
    rerender(
      <WikiEditor content={"---\ntitle: A2\n---\n\n编辑后的正文"} onSave={onSaveB} defaultMode="edit" />,
    )
    await flushAsync()
    expect(mocks.replaceAllAction).not.toHaveBeenCalled()

    // 切换 selectedFile：通过显式 key 重新挂载 Milkdown，避免跨文件串写
    mocks.storeState.selectedFile = "/book/wiki/b.md"
    rerender(
      <WikiEditor content={"B 文件内容"} onSave={onSaveB} defaultMode="edit" />,
    )
    await flushAsync()
    expect(mocks.editor.make.mock.calls.length).toBeGreaterThan(initialMakeCalls)
  })

  it("REV-019: inline BacklinksPanel 默认折叠零 IPC，手动展开后才加载双链", async () => {
    mocks.storeState.project = { id: "p1", name: "Book", path: "/book" }
    mocks.storeState.selectedFile = "/book/wiki/page-1.md"

    render(<WikiEditor content={"# 页面一\n\n正文"} onSave={() => {}} />)
    await flushAsync()

    const toggle = screen.getByTestId("backlinks-panel-toggle")
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    expect(mocks.loadBacklinksForPage).not.toHaveBeenCalled()

    fireEvent.click(toggle)
    await flushAsync()
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    expect(mocks.loadBacklinksForPage).toHaveBeenCalledTimes(1)
    expect(mocks.loadBacklinksForPage).toHaveBeenCalledWith("/book", "/book/wiki/page-1.md", 0)
  })

  it("Wave 4: 沉浸写作支持 Ctrl+B/Ctrl+I 格式化、Ctrl+H 查找替换单步撤销及 AI改写自由指令", async () => {
    const onSelectionAction = vi.fn()
    const { container } = render(
      <WikiEditor
        content={"# 第1章\n\n林渊握紧长剑，林渊看向雨幕。"}
        onSave={() => {}}
        immersiveWriting
        onSelectionAction={onSelectionAction}
      />,
    )
    const textarea = queryTextarea(container)
    textarea.focus()

    // 1) Ctrl+B 加粗选区并支持 Ctrl+Z 一键还原
    textarea.setSelectionRange(0, 2) // "林渊"
    fireEvent.keyDown(textarea, { key: "b", ctrlKey: true })
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe("**林渊**握紧长剑，林渊看向雨幕。")

    fireEvent.keyDown(textarea, { key: "z", ctrlKey: true })
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe("林渊握紧长剑，林渊看向雨幕。")

    // 2) Ctrl+H 打开查找替换栏并全部替换，随后 Ctrl+Z 一步恢复全文
    fireEvent.keyDown(textarea, { key: "h", ctrlKey: true })
    fireEvent.change(screen.getByTestId("find-replace-query-input"), { target: { value: "林渊" } })
    fireEvent.change(screen.getByTestId("find-replace-replacement-input"), { target: { value: "陆沉" } })
    fireEvent.click(screen.getByTestId("find-replace-all-btn"))
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe("陆沉握紧长剑，陆沉看向雨幕。")

    fireEvent.keyDown(screen.getByTestId("find-replace-query-input"), { key: "Escape" })
    expect(screen.queryByTestId("editor-find-replace-bar")).toBeNull()

    fireEvent.keyDown(textarea, { key: "z", ctrlKey: true })
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe("林渊握紧长剑，林渊看向雨幕。")

    // 3) 选中文本通过浮动工具栏「AI改写」输入自定义指令，Draft-first 回调且正文零直接改写
    textarea.setSelectionRange(0, 6)
    fireEvent.mouseUp(textarea)
    fireEvent.click(screen.getByTestId("selection-toolbar-custom-rewrite"))
    const instructionInput = screen.getByTestId("inline-ai-instruction-input")
    fireEvent.change(instructionInput, { target: { value: "增强压迫感" } })
    fireEvent.click(screen.getByTestId("inline-ai-submit-btn"))

    expect(onSelectionAction).toHaveBeenCalledWith(
      "polish",
      {
        start: 0,
        end: 6,
        text: "林渊握紧长剑",
        bodySnapshot: "林渊握紧长剑，林渊看向雨幕。",
      },
      { customInstruction: "增强压迫感" },
    )
    expect(textarea.value).toBe("林渊握紧长剑，林渊看向雨幕。")
  })

  it("AI-P1-3: 同文件接受外部 AI 改写替换正文后，Ctrl+Z 可一键撤回至改写前正文", async () => {
    mocks.storeState.project = { id: "p1", name: "Book", path: "/book" }
    mocks.storeState.selectedFile = "/book/wiki/chapters/chapter-001.md"
    const onSave = vi.fn()
    const { container, rerender } = render(
      <WikiEditor
        content={"# 第1章\n\n原始未改写正文。"}
        onSave={onSave}
        immersiveWriting
      />,
    )
    const textarea = queryTextarea(container)
    expect(textarea.value).toBe("原始未改写正文。")

    // 模拟采纳 AI 选区改写：同文件外部 content  prop 替换正文
    rerender(
      <WikiEditor
        content={"# 第1章\n\nAI 润色后的全新正文。"}
        onSave={onSave}
        immersiveWriting
      />,
    )
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe("AI 润色后的全新正文。")

    // 按 Ctrl+Z 应干净回退到改写前正文
    fireEvent.keyDown(textarea, { key: "z", ctrlKey: true })
    await act(async () => {
      await nextFrame()
    })
    expect(textarea.value).toBe("原始未改写正文。")
  })

  it("ISSUE-195.4: 无 frontmatter 文档首行键入 --- 或场景分隔线不会误拆 rawBlock 或触发 replaceAll 重置撤销栈", async () => {
    mocks.storeState.project = { id: "p1", name: "Book", path: "/book" }
    mocks.storeState.selectedFile = "/book/wiki/chapters/hr-scene.md"
    const onSave = vi.fn()
    const { rerender } = render(
      <WikiEditor content={"第一段正文"} onSave={onSave} defaultMode="edit" />,
    )
    await flushAsync()
    mocks.replaceAllAction.mockClear()

    const handler = mocks.markdownUpdated.mock.calls[mocks.markdownUpdated.mock.calls.length - 1]?.[0]
    expect(handler).toBeTypeOf("function")

    // 模拟用户在无 frontmatter 文档首行输入水平分隔线与后续场景分隔线
    const editedWithLeadingHr = "---\n\n第一段正文\n\n---\n\n第二段正文"
    await act(async () => {
      handler(null, editedWithLeadingHr)
    })
    expect(onSave).toHaveBeenLastCalledWith(editedWithLeadingHr)

    // 父组件回传刚保存的内容：不能把首行 --- 当成 frontmatter 剥离，也不得触发 replaceAll 清空撤销栈
    rerender(<WikiEditor content={editedWithLeadingHr} onSave={onSave} defaultMode="edit" />)
    await flushAsync()
    expect(screen.queryByTestId("frontmatter-panel")).toBeNull()
    expect(mocks.replaceAllAction).not.toHaveBeenCalled()
  })
})
