// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"

const mockState = vi.hoisted(() => ({
  loading: false,
  editor: null as null | {
    status?: string
    action: (fn: unknown) => unknown
  },
  getMarkdownMode: "ok" as "ok" | "missing" | "non-string" | "throw",
  hasCallCommand: true,
  hasInsert: true,
  hasCommands: true,
  hasEditorViewCtx: false,
  insertThrows: false,
  formatThrows: false,
  capturedMarkdownUpdated: null as null | ((ctx: unknown, markdown: string) => void),
  capturedMounted: null as null | ((ctx: unknown) => void),
  capturedBlur: null as null | ((ctx: unknown) => void),
}))

vi.mock("@milkdown/kit/core", () => ({
  rootCtx: "rootCtx",
  defaultValueCtx: "defaultValueCtx",
  editorViewOptionsCtx: "editorViewOptionsCtx",
  get editorViewCtx() {
    return mockState.hasEditorViewCtx ? "editorViewCtx" : undefined
  },
  Editor: {
    make() {
      const listeners = {
        markdownUpdated(fn: (ctx: unknown, markdown: string) => void) {
          mockState.capturedMarkdownUpdated = fn
        },
        mounted(fn: (ctx: unknown) => void) {
          mockState.capturedMounted = fn
        },
        blur(fn: (ctx: unknown) => void) {
          mockState.capturedBlur = fn
        },
      }
      const fakeCtx = {
        set: vi.fn(),
        update: vi.fn((_k: unknown, updater: (prev: Record<string, unknown>) => Record<string, unknown>) => {
          const next = updater({ attributes: {} })
          if (typeof next.editable === "function") next.editable()
        }),
        get: vi.fn(() => listeners),
      }
      const builder = {
        config(fn: unknown) {
          if (typeof fn === "function") fn(fakeCtx)
          return builder
        },
        use() {
          return builder
        },
      }
      return builder
    },
  },
}))

vi.mock("@milkdown/kit/utils", () => ({
  get getMarkdown() {
    if (mockState.getMarkdownMode === "missing") return undefined
    return () => () => {
      if (mockState.getMarkdownMode === "throw") throw new Error("serialize-boom")
      if (mockState.getMarkdownMode === "non-string") return 42
      return "serialized-md"
    }
  },
  get callCommand() {
    if (!mockState.hasCallCommand) return undefined
    return (key: unknown, payload?: unknown) => () => ({ key, payload })
  },
  get insert() {
    if (!mockState.hasInsert) return undefined
    return (md: string) => () => md
  },
  replaceAll: (md: string, flush?: boolean) => () => ({ md, flush }),
}))

vi.mock("@milkdown/kit/preset/commonmark", () => ({
  commonmark: {},
  get toggleStrongCommand() {
    return mockState.hasCommands ? { key: "strong" } : undefined
  },
  get toggleEmphasisCommand() {
    return mockState.hasCommands ? { key: "em" } : undefined
  },
  get wrapInHeadingCommand() {
    return mockState.hasCommands ? { key: "h2" } : undefined
  },
  get wrapInBulletListCommand() {
    return mockState.hasCommands ? { key: "ul" } : undefined
  },
}))

vi.mock("@milkdown/kit/preset/gfm", () => ({ gfm: {} }))
vi.mock("@milkdown/kit/plugin/history", () => ({ history: {} }))
vi.mock("@milkdown/kit/plugin/listener", () => ({ listener: {}, listenerCtx: "listenerCtx" }))
vi.mock("@milkdown/plugin-math", () => ({ math: {}, katexOptionsCtx: { key: "katex" } }))
vi.mock("@milkdown/theme-nord", () => ({ nord: {} }))

vi.mock("@milkdown/react", () => ({
  Milkdown: () => null,
  MilkdownProvider: ({ children }: { children: React.ReactNode }) => children,
  useEditor: (factory: (root: HTMLElement) => unknown) => {
    factory(document.createElement("div"))
    return {
      loading: mockState.loading,
      get: () => mockState.editor,
    }
  },
}))

import {
  MilkdownProseMirrorSurface,
  type MilkdownRichHandle,
} from "./milkdown-prosemirror-surface"
import { MilkdownSlashPopover } from "./milkdown-slash-popover"

beforeEach(() => {
  setupDomGlobals()
  mockState.loading = false
  mockState.editor = {
    status: "Created",
    action: (fn: unknown) => {
      if (mockState.formatThrows || mockState.insertThrows) {
        throw new Error("editor-action-boom")
      }
      return typeof fn === "function" ? fn() : fn
    },
  }
  mockState.getMarkdownMode = "ok"
  mockState.hasCallCommand = true
  mockState.hasInsert = true
  mockState.hasCommands = true
  mockState.hasEditorViewCtx = false
  mockState.insertThrows = false
  mockState.formatThrows = false
  mockState.capturedMarkdownUpdated = null
  mockState.capturedMounted = null
  mockState.capturedBlur = null
})

afterEach(() => {
  cleanup()
})

describe("MilkdownProseMirrorSurface defensive branches", () => {
  it("覆盖 readMarkdownFromCtx / readEditorMarkdown 的异常、非字符串与非 Created 状态", () => {
    const onSave = vi.fn()
    mockState.getMarkdownMode = "throw"
    const v1 = render(
      <MilkdownProseMirrorSurface
        content="init"
        readOnly={false}
        onSave={onSave}
        onSaveShortcut={vi.fn()}
      />,
    )
    mockState.capturedMounted?.({})
    mockState.capturedBlur?.({})
    v1.unmount()
    expect(onSave).not.toHaveBeenCalled()

    mockState.getMarkdownMode = "non-string"
    mockState.editor = { status: "Loading", action: (fn) => (typeof fn === "function" ? fn() : fn) }
    const v2 = render(
      <MilkdownProseMirrorSurface
        content="init"
        readOnly={false}
        onSave={onSave}
        onSaveShortcut={vi.fn()}
      />,
    )
    mockState.capturedMounted?.({})
    mockState.capturedBlur?.({})
    v2.unmount()

    mockState.getMarkdownMode = "missing"
    const v3 = render(
      <MilkdownProseMirrorSurface
        content="init"
        readOnly={false}
        onSave={onSave}
        onSaveShortcut={vi.fn()}
      />,
    )
    mockState.capturedMounted?.({})
    v3.unmount()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("覆盖 applyFormat 与 insertMarkdown 的 readOnly、缺命令、缺 editor 与抛错降级", () => {
    const handleRef: { current: MilkdownRichHandle | null } = { current: null }
    const onHandleReady = (h: MilkdownRichHandle | null) => {
      handleRef.current = h
    }

    const v1 = render(
      <MilkdownProseMirrorSurface
        content="init"
        readOnly={true}
        onSave={vi.fn()}
        onSaveShortcut={vi.fn()}
        onHandleReady={onHandleReady}
      />,
    )
    expect(handleRef.current?.applyFormat("bold")).toBe(false)
    expect(handleRef.current?.insertMarkdown("x")).toBe(false)
    v1.unmount()

    const v2 = render(
      <MilkdownProseMirrorSurface
        content="init"
        readOnly={false}
        onSave={vi.fn()}
        onSaveShortcut={vi.fn()}
        onHandleReady={onHandleReady}
      />,
    )
    expect(handleRef.current?.applyFormat("bold")).toBe(true)
    expect(handleRef.current?.applyFormat("italic")).toBe(true)
    expect(handleRef.current?.applyFormat("heading2")).toBe(true)
    expect(handleRef.current?.applyFormat("list")).toBe(true)
    expect(handleRef.current?.insertMarkdown("hi")).toBe(true)

    mockState.hasCommands = false
    expect(handleRef.current?.applyFormat("bold")).toBe(false)
    expect(handleRef.current?.applyFormat("italic")).toBe(false)
    expect(handleRef.current?.applyFormat("heading2")).toBe(false)
    expect(handleRef.current?.applyFormat("list")).toBe(false)

    mockState.hasCallCommand = false
    expect(handleRef.current?.applyFormat("bold")).toBe(false)
    mockState.hasInsert = false
    expect(handleRef.current?.insertMarkdown("hi")).toBe(false)

    mockState.hasCallCommand = true
    mockState.hasCommands = true
    mockState.hasInsert = true
    mockState.formatThrows = true
    expect(handleRef.current?.applyFormat("bold")).toBe(false)
    mockState.formatThrows = false
    mockState.insertThrows = true
    expect(handleRef.current?.insertMarkdown("hi")).toBe(false)

    mockState.editor = null
    expect(handleRef.current?.applyFormat("bold")).toBe(false)
    expect(handleRef.current?.insertMarkdown("hi")).toBe(false)
    v2.unmount()
  })

  it("覆盖外部 content 同步期间的回声抑制、loading 跳过与同内容去重", () => {
    const onSave = vi.fn()
    mockState.loading = true
    const { rerender, unmount } = render(
      <MilkdownProseMirrorSurface
        content="v1"
        readOnly={false}
        onSave={onSave}
        onSaveShortcut={vi.fn()}
      />,
    )
    // loading=true 时跳过外部同步
    rerender(
      <MilkdownProseMirrorSurface
        content="v2"
        readOnly={false}
        onSave={onSave}
        onSaveShortcut={vi.fn()}
      />,
    )

    // 同步期间触发 markdownUpdated -> 命中 isSyncingExternalRef.current=true
    mockState.loading = false
    mockState.editor = {
      status: "Created",
      action: () => {
        mockState.capturedMarkdownUpdated?.({}, "v3-echo")
        return "v3-echo"
      },
    }
    rerender(
      <MilkdownProseMirrorSurface
        content="v3-echo"
        readOnly={false}
        onSave={onSave}
        onSaveShortcut={vi.fn()}
      />,
    )
    // 同 baseline 再次触发 markdownUpdated 应被去重
    mockState.capturedMarkdownUpdated?.({}, "v3-echo")
    expect(onSave).not.toHaveBeenCalled()

    // 新内容正常触发 onSave
    mockState.capturedMarkdownUpdated?.({}, "v4-user")
    expect(onSave).toHaveBeenCalledWith("v4-user")
    unmount()
  })

  it("ISSUE-195.4: insertText 覆盖 editorViewCtx 直写、insert 降级、readOnly 与抛错分支", () => {
    const handleRef: { current: MilkdownRichHandle | null } = { current: null }
    const onHandleReady = (h: MilkdownRichHandle | null) => {
      handleRef.current = h
    }

    // 1) readOnly 直接拒绝
    const vReadOnly = render(
      <MilkdownProseMirrorSurface
        content="init"
        readOnly={true}
        onSave={vi.fn()}
        onSaveShortcut={vi.fn()}
        onHandleReady={onHandleReady}
      />,
    )
    expect(handleRef.current?.insertText?.("/")).toBe(false)
    vReadOnly.unmount()

    // 2) editorViewCtx 可用时走 ProseMirror transaction
    const dispatch = vi.fn()
    const insertTextTr = vi.fn((text: string) => ({ inserted: text }))
    mockState.hasEditorViewCtx = true
    mockState.editor = {
      status: "Created",
      action: (fn: unknown) => {
        if (typeof fn === "function") {
          return (fn as (ctx: { get: (k: unknown) => unknown }) => unknown)({
            get: (k: unknown) =>
              k === "editorViewCtx"
                ? { state: { tr: { insertText: insertTextTr } }, dispatch }
                : undefined,
          })
        }
        return fn
      },
    }
    const vEdit = render(
      <MilkdownProseMirrorSurface
        content="init"
        readOnly={false}
        onSave={vi.fn()}
        onSaveShortcut={vi.fn()}
        onHandleReady={onHandleReady}
      />,
    )
    expect(handleRef.current?.insertText?.("/")).toBe(true)
    expect(insertTextTr).toHaveBeenCalledWith("/")
    expect(dispatch).toHaveBeenCalledWith({ inserted: "/" })

    // 3) editorViewCtx 缺失时降级到 milkdownUtils.insert
    mockState.hasEditorViewCtx = false
    mockState.editor = {
      status: "Created",
      action: (fn: unknown) => (typeof fn === "function" ? fn() : fn),
    }
    expect(handleRef.current?.insertText?.("/")).toBe(true)

    // 4) 抛错返回 false
    mockState.editor = {
      status: "Created",
      action: () => {
        throw new Error("insert-text-boom")
      },
    }
    expect(handleRef.current?.insertText?.("/")).toBe(false)
    vEdit.unmount()
  })

  it("ISSUE-195.4: onCompositionEnd 在斜杠菜单打开时清理刚提交的中文 IME 文本并转发过滤词，且不误删前文", () => {
    const dispatch = vi.fn()
    const deleteTr = vi.fn((from: number, to: number) => ({ deleted: [from, to] }))
    let currentPreceding = "标题"
    mockState.hasEditorViewCtx = true
    mockState.editor = {
      status: "Created",
      action: (fn: unknown) => {
        if (typeof fn === "function") {
          return (fn as (ctx: { get: (k: unknown) => unknown }) => unknown)({
            get: (k: unknown) =>
              k === "editorViewCtx"
                ? {
                    state: {
                      selection: { from: 6, to: 6 },
                      doc: { textBetween: () => currentPreceding },
                      tr: { delete: deleteTr },
                    },
                    dispatch,
                  }
                : undefined,
          })
        }
        return fn
      },
    }
    const onSlashCompositionEnd = vi.fn()
    const { getByTestId, rerender, unmount } = render(
      <MilkdownProseMirrorSurface
        content="原有正文"
        readOnly={false}
        onSave={vi.fn()}
        onSaveShortcut={vi.fn()}
        slashOpen={true}
        onSlashCompositionEnd={onSlashCompositionEnd}
      />,
    )

    const surface = getByTestId("milkdown-rich-surface")
    fireEvent.compositionEnd(surface, { data: "标题" })
    expect(deleteTr).toHaveBeenCalledWith(4, 6)
    expect(dispatch).toHaveBeenCalledWith({ deleted: [4, 6] })
    expect(onSlashCompositionEnd).toHaveBeenCalledWith("标题")

    // 前文不匹配时不误删
    dispatch.mockClear()
    deleteTr.mockClear()
    currentPreceding = "正文"
    fireEvent.compositionEnd(surface, { data: "表格" })
    expect(deleteTr).not.toHaveBeenCalled()
    expect(onSlashCompositionEnd).toHaveBeenLastCalledWith("表格")

    // 纯空白或斜杠关闭时不触发
    onSlashCompositionEnd.mockClear()
    fireEvent.compositionEnd(surface, { data: "   " })
    expect(onSlashCompositionEnd).not.toHaveBeenCalled()

    rerender(
      <MilkdownProseMirrorSurface
        content="原有正文"
        readOnly={false}
        onSave={vi.fn()}
        onSaveShortcut={vi.fn()}
        slashOpen={false}
        onSlashCompositionEnd={onSlashCompositionEnd}
      />,
    )
    fireEvent.compositionEnd(surface, { data: "标题" })
    expect(onSlashCompositionEnd).not.toHaveBeenCalled()
    unmount()
  })
})

describe("MilkdownSlashPopover closed state", () => {
  it("open=false 时返回 null", () => {
    const { container } = render(
      <MilkdownSlashPopover
        open={false}
        query=""
        items={[]}
        activeIndex={0}
        activeCategory="all"
        onSelect={vi.fn()}
        onHoverIndex={vi.fn()}
        onCategoryChange={vi.fn()}
        onDismiss={vi.fn()}
      />,
    )
    expect(container.firstChild).toBeNull()
  })
})
