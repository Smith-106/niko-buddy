// @vitest-environment jsdom
import { StrictMode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, screen } from "@testing-library/react"
import { act, render, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import { editorViewCtx } from "@milkdown/kit/core"
import type { Editor } from "@milkdown/kit/core"
import { listenerCtx } from "@milkdown/kit/plugin/listener"
import { MilkdownWysiwygEditor } from "./milkdown-wysiwyg-editor"
import { clearAllEditorUnsaved, hasRegisteredUnsavedEdits } from "@/components/layout/use-unsaved-close-guard"

const captured = vi.hoisted(() => ({
  editor: null as Editor | null,
}))

vi.mock("@milkdown/theme-nord/style.css?inline", () => ({
  default: ".milkdown { color: inherit; }",
}))

vi.mock("@milkdown/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@milkdown/react")>()
  return {
    ...actual,
    useEditor: (factory: Parameters<typeof actual.useEditor>[0], deps?: Parameters<typeof actual.useEditor>[1]) => {
      const handle = actual.useEditor(factory, deps)
      const current = handle.get()
      if (current) captured.editor = current
      return handle
    },
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  captured.editor = null
  setupDomGlobals()
  clearAllEditorUnsaved()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  clearAllEditorUnsaved()
})

function insertTextIntoMilkdown(editor: Editor, text: string): void {
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    const endPos = Math.max(1, view.state.doc.content.size - 1)
    view.dispatch(view.state.tr.insertText(text, endPos))
  })
}

describe("MilkdownWysiwygEditor (REV2-017)", () => {
  it("编辑后在 200ms 防抖窗口内卸载时，同步刷出最新 markdown 且不重复回调", async () => {
    let dirtyDuringSave = false
    const onSave = vi.fn((_markdown: string) => {
      dirtyDuringSave = hasRegisteredUnsavedEdits()
    })
    const view = render(<MilkdownWysiwygEditor content={"第一段内容"} onSave={onSave} />)

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    // 模拟用户键入尾部内容（@milkdown/plugin-listener 的 200ms 防抖尚未触发）
    act(() => {
      insertTextIntoMilkdown(captured.editor!, "——尾部补充")
    })
    expect(onSave).not.toHaveBeenCalled()

    // 在 <200ms 内立即卸载（如点击「完成」或切换文件）
    view.unmount()

    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave.mock.calls[0]?.[0]).toContain("第一段内容——尾部补充")
    expect(dirtyDuringSave).toBe(true)

    // 等待超过 200ms，确认防抖被取消且不会重复调用 onSave
    await new Promise((resolve) => setTimeout(resolve, 260))
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it("失焦（blur）时立即刷出未落盘尾部编辑，且后续防抖与卸载不重复触发 onSave", async () => {
    const onSave = vi.fn()
    const view = render(<MilkdownWysiwygEditor content={"原始正文"} onSave={onSave} />)

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    act(() => {
      insertTextIntoMilkdown(captured.editor!, "·已失焦编辑")
    })
    expect(onSave).not.toHaveBeenCalled()

    // 触发 Milkdown listener 注册的 blur 回调
    act(() => {
      captured.editor!.action((ctx) => {
        const { listeners } = ctx.get(listenerCtx)
        for (const fn of listeners.blur) fn(ctx)
      })
    })

    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave.mock.calls[0]?.[0]).toContain("原始正文·已失焦编辑")
    expect(hasRegisteredUnsavedEdits()).toBe(true)

    // 等待 200ms 防抖窗口结束后再卸载，确认去重不会重复调用
    await new Promise((resolve) => setTimeout(resolve, 260))
    view.unmount()
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(hasRegisteredUnsavedEdits()).toBe(false)
  })

  it("StrictMode 挂载且无任何用户编辑时直接卸载，不误触发 onSave 或 markDirty", async () => {
    const onSave = vi.fn()
    const view = render(
      <StrictMode>
        <MilkdownWysiwygEditor content={"# 标题\n\n未修改正文"} onSave={onSave} />
      </StrictMode>,
    )

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    view.unmount()
    expect(onSave).not.toHaveBeenCalled()
    expect(hasRegisteredUnsavedEdits()).toBe(false)
  })

  it("外部 content 变更通过 replaceAll 同步后立即卸载，不回声触发 onSave", async () => {
    const onSave = vi.fn()
    const view = render(<MilkdownWysiwygEditor content={"版本一"} onSave={onSave} />)

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    view.rerender(<MilkdownWysiwygEditor content={"版本二外部同步"} onSave={onSave} />)
    await act(async () => {
      await Promise.resolve()
    })

    view.unmount()
    expect(onSave).not.toHaveBeenCalled()
  })
})

function mockWindowSelection(selection: Partial<Selection> | null): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(window, "getSelection").mockReturnValue(selection as Selection | null)
}

describe("MilkdownWysiwygEditor (three-mode UI, toolbar, preview & slash)", () => {
  it("首次挂载注入 nord @layer 样式且二次挂载幂等跳过", () => {
    document.head.querySelectorAll('style[data-qmai-milkdown-theme="nord"]').forEach((el) => el.remove())
    const v1 = render(<MilkdownWysiwygEditor content="a" onSave={vi.fn()} defaultSurfaceMode="source" />)
    const stylesAfterFirst = document.head.querySelectorAll('style[data-qmai-milkdown-theme="nord"]')
    expect(stylesAfterFirst).toHaveLength(1)
    expect(stylesAfterFirst[0]?.textContent).toContain("@layer milkdown-theme")

    const v2 = render(<MilkdownWysiwygEditor content="b" onSave={vi.fn()} defaultSurfaceMode="source" />)
    expect(document.head.querySelectorAll('style[data-qmai-milkdown-theme="nord"]')).toHaveLength(1)
    v1.unmount()
    v2.unmount()
  })

  it("支持 source/wysiwyg/preview 三模式往返切换并保留预预览模式", () => {
    const onSave = vi.fn()
    render(<MilkdownWysiwygEditor content="# 标题" onSave={onSave} defaultSurfaceMode="source" />)
    expect(screen.getByTestId("milkdown-editor-textarea")).toBeInTheDocument()

    // source -> preview -> source
    fireEvent.click(screen.getByTestId("milkdown-toggle-preview"))
    expect(screen.getByTestId("milkdown-preview-surface")).toBeInTheDocument()
    expect(screen.getByTestId("milkdown-slash-trigger")).toBeDisabled()
    fireEvent.click(screen.getByTestId("milkdown-toggle-preview"))
    expect(screen.getByTestId("milkdown-editor-textarea")).toBeInTheDocument()

    // source -> wysiwyg -> preview -> wysiwyg
    fireEvent.click(screen.getByTestId("milkdown-toggle-wysiwyg"))
    expect(screen.getByTestId("milkdown-rich-surface")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("milkdown-toggle-preview"))
    expect(screen.getByTestId("milkdown-preview-surface")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("milkdown-toggle-preview"))
    expect(screen.getByTestId("milkdown-rich-surface")).toBeInTheDocument()

    // wysiwyg -> source
    fireEvent.click(screen.getByTestId("milkdown-toggle-wysiwyg"))
    expect(screen.getByTestId("milkdown-editor-textarea")).toBeInTheDocument()
  })

  it("readOnly 模式下隐藏保存按钮并禁用格式与斜杠按钮", () => {
    const onSave = vi.fn()
    render(<MilkdownWysiwygEditor content="只读内容" onSave={onSave} readOnly defaultSurfaceMode="source" />)
    expect(screen.queryByTestId("milkdown-save-btn")).toBeNull()
    expect(screen.getByTestId("milkdown-slash-trigger")).toBeDisabled()
    fireEvent.click(screen.getByTestId("milkdown-slash-trigger"))
    expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()
    fireEvent.keyDown(window, { key: "s", ctrlKey: true })
    expect(onSave).not.toHaveBeenCalled()
  })

  it("SafeMarkdownPreview 安全渲染块级与行内语法并阻断危险链接", () => {
    const markdown = [
      "",
      "---",
      "***",
      "___",
      "# H1 标题",
      "## H2 标题",
      "### H3 标题",
      "#### H4 标题",
      "- [x] 已完成任务",
      "* [X] 大写完成",
      "- [ ] 待办任务",
      "1. 有序一",
      "- 无序一",
      "* 无序二",
      "> 引用段落",
      "纯文本无任何行内标记",
      "混合 `code` **加粗** *斜体* ~~删除~~ [[双链实体]] [外链](https://example.com) [危险](javascript:alert(1)) [本地](/local)",
      "```ts",
      "const x = 1",
      "```",
      "```",
      "plain code",
      "```",
      "| 列一 | 列二 | 列三 |",
      "| --- | :---: | ---: |",
      "| A | **B** | `C` |",
      "| 缺列 |",
      "```js",
      "unclosed eof",
    ].join("\r\n")

    render(<MilkdownWysiwygEditor content={markdown} onSave={vi.fn()} defaultSurfaceMode="preview" />)
    const preview = screen.getByTestId("milkdown-preview-surface")
    expect(preview.querySelector("hr")).not.toBeNull()
    expect(preview.querySelector("h1")?.textContent).toBe("H1 标题")
    expect(preview.querySelector("h2")?.textContent).toBe("H2 标题")
    expect(preview.querySelector("h3")?.textContent).toBe("H3 标题")
    expect(preview.querySelector("h4")?.textContent).toBe("H4 标题")
    expect(preview.querySelector("blockquote")?.textContent).toBe("引用段落")
    expect(preview.querySelector("strong")?.textContent).toBe("加粗")
    expect(preview.querySelector("em")?.textContent).toBe("斜体")
    expect(preview.querySelector("del")?.textContent).toBe("删除")
    expect(preview.querySelector("code")?.textContent).toBe("code")
    expect(preview.querySelector("table")).not.toBeNull()
    expect(preview.querySelector("pre[data-lang='ts']")).not.toBeNull()
    expect(preview.querySelector("pre[data-lang='js']")?.textContent).toContain("unclosed eof")

    const links = preview.querySelectorAll("a")
    expect(links).toHaveLength(1)
    expect(links[0]?.getAttribute("href")).toBe("https://example.com")
    expect(preview.textContent).toContain("危险")
    expect(preview.textContent).toContain("本地")
    expect(preview.innerHTML).not.toContain("javascript:")
  })

  it("Source 模式覆盖格式包裹、Ctrl+S/Meta+S 快捷键、全局保存与斜杠菜单全交互", async () => {
    const rafQueue: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof requestAnimationFrame

    try {
      const onSave = vi.fn()
      const onChange = vi.fn()
      const { unmount } = render(
        <MilkdownWysiwygEditor
          content="原始正文"
          onSave={onSave}
          onChange={onChange}
          defaultSurfaceMode="source"
        />,
      )
      const textarea = screen.getByTestId("milkdown-editor-textarea") as HTMLTextAreaElement

      // 普通编辑并点击保存按钮
      fireEvent.change(textarea, { target: { value: "修改后", selectionStart: 3 } })
      expect(onChange).toHaveBeenCalledWith("修改后")
      fireEvent.click(screen.getByTestId("milkdown-save-btn"))
      expect(onSave).toHaveBeenLastCalledWith("修改后")

      // 选中文本并点击 4 个格式按钮（Heading2 / Bold / Italic / Bullet list）
      textarea.setSelectionRange(0, 2)
      const buttons = screen.getAllByRole("button")
      // 前 4 个按钮为格式按钮；在 source 模式 onMouseDown 不 preventDefault
      for (let i = 0; i < 4; i += 1) {
        const mdEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
        buttons[i]!.dispatchEvent(mdEvent)
        expect(mdEvent.defaultPrevented).toBe(false)
        fireEvent.click(buttons[i]!)
      }
      // 执行 queued rAF 覆盖 focusTextareaSelection 成功路径
      rafQueue.splice(0).forEach((cb) => cb(0))

      // 快捷键 Ctrl+S / Meta+S（textarea 内与 window 全局监听）
      fireEvent.keyDown(textarea, { key: "s", ctrlKey: true })
      expect(onSave.mock.calls.length).toBeGreaterThanOrEqual(2)
      textarea.focus()
      fireEvent.keyDown(window, { key: "a", ctrlKey: true })
      fireEvent.keyDown(window, { key: "S", metaKey: true })
      expect(onSave.mock.calls.length).toBeGreaterThanOrEqual(3)

      // 失去焦点后 window Ctrl+S 不触发保存
      textarea.blur()
      const callsBeforeBlurShortcut = onSave.mock.calls.length
      fireEvent.keyDown(window, { key: "s", ctrlKey: true })
      expect(onSave.mock.calls.length).toBe(callsBeforeBlurShortcut)

      // 触发斜杠命令菜单：输入 "前文 /bg"
      fireEvent.change(textarea, { target: { value: "前文 /bg", selectionStart: 6 } })
      expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
      expect(screen.getByText("/bg")).toBeInTheDocument()

      // 方向键导航与 Escape 关闭
      fireEvent.keyDown(textarea, { key: "ArrowDown" })
      fireEvent.keyDown(textarea, { key: "ArrowUp" })
      fireEvent.keyDown(textarea, { key: "Escape" })
      expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()

      // 工具栏斜杠按钮打开 -> 分类切换 -> hover -> 无匹配空态 -> 点击 Esc 按钮关闭
      fireEvent.click(screen.getByTestId("milkdown-slash-trigger"))
      expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
      fireEvent.mouseDown(screen.getByTestId("slash-cat-review"))
      fireEvent.mouseDown(screen.getByTestId("slash-cat-all"))
      const firstItem = screen.getByTestId("slash-item-heading-1")
      fireEvent.mouseEnter(firstItem)
      fireEvent.click(screen.getByRole("button", { name: "Esc" }))
      expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()

      // 输入无匹配 query 展示空态
      fireEvent.change(textarea, { target: { value: "/zzzznotfound", selectionStart: 13 } })
      expect(screen.getByTestId("milkdown-slash-empty")).toBeInTheDocument()
      fireEvent.keyDown(textarea, { key: "Escape" })

      // 打开后按 Enter 选中插入，以及鼠标点击 slash-item 插入
      fireEvent.change(textarea, { target: { value: "/h1", selectionStart: 3 } })
      fireEvent.keyDown(textarea, { key: "Enter" })
      expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()
      fireEvent.click(screen.getByTestId("milkdown-slash-trigger"))
      fireEvent.mouseDown(screen.getByTestId("slash-item-heading-2"))
      expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()

      // 触发斜杠按钮开关关闭路径
      fireEvent.click(screen.getByTestId("milkdown-slash-trigger"))
      expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
      fireEvent.click(screen.getByTestId("milkdown-slash-trigger"))
      expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()

      // 斜杠菜单关闭时按 ArrowDown 覆盖 !slashState.open 早退分支
      fireEvent.keyDown(textarea, { key: "ArrowDown" })
      expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()

      // 卸载后执行残留 rAF，覆盖 !mountedRef.current 早退分支
      fireEvent.click(buttons[1]!)
      unmount()
      rafQueue.splice(0).forEach((cb) => cb(0))
    } finally {
      globalThis.requestAnimationFrame = origRaf
    }
  })

  it("WYSIWYG 模式覆盖格式按钮、斜杠触发光标判定、键盘过滤与 markdownUpdated", async () => {
    const onSave = vi.fn()
    const onChange = vi.fn()
    const view = render(<MilkdownWysiwygEditor content="初始段落" onSave={onSave} onChange={onChange} />)

    // 富文本实例就绪前点击格式按钮与斜杠命令（覆盖 richHandleRef 为空 fallback 分支）
    const toolbarBtns = screen.getAllByRole("button")
    fireEvent.click(toolbarBtns[0]!)
    fireEvent.click(toolbarBtns[1]!)

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    // wysiwyg 模式下格式按钮 onMouseDown 触发 preventDefault
    const mdEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    toolbarBtns[1]!.dispatchEvent(mdEvent)
    expect(mdEvent.defaultPrevented).toBe(true)

    // 点击全部 4 个格式按钮覆盖 executeMilkdownFormat
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(toolbarBtns[i]!)
    }

    const richSurface = screen.getByTestId("milkdown-rich-surface")
    // Ctrl+S 快捷键
    fireEvent.keyDown(richSurface, { key: "s", ctrlKey: true })
    expect(onSave).toHaveBeenCalled()

    // 测试 isCursorAtSlashTriggerPosition 各类选区
    const selSpy = mockWindowSelection(null)
    fireEvent.keyDown(richSurface, { key: "/" })
    expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()

    // WYSIWYG 斜杠菜单键盘流：ArrowDown / ArrowUp / 字符输入 / Backspace / 无关键 Tab / 空 query Backspace
    fireEvent.keyDown(richSurface, { key: "ArrowDown" })
    fireEvent.keyDown(richSurface, { key: "ArrowUp" })
    fireEvent.keyDown(richSurface, { key: "b" })
    expect(screen.getByText("/b")).toBeInTheDocument()
    fireEvent.keyDown(richSurface, { key: "Tab" })
    fireEvent.keyDown(richSurface, { key: "Backspace" })
    expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
    // 再次 Backspace 关闭
    fireEvent.keyDown(richSurface, { key: "Backspace" })
    expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()

    // 非空白字符后按 `/` 不触发菜单
    const wordNode = document.createTextNode("abc")
    selSpy.mockReturnValue({
      rangeCount: 1,
      isCollapsed: true,
      anchorNode: wordNode,
      anchorOffset: 3,
    } as unknown as Selection)
    fireEvent.keyDown(richSurface, { key: "/" })
    expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()

    // 空白字符后按 `/` 触发菜单，hover/分类切换/Enter 选中插入
    const wsNode = document.createTextNode("a ")
    selSpy.mockReturnValue({
      rangeCount: 1,
      isCollapsed: true,
      anchorNode: wsNode,
      anchorOffset: 2,
    } as unknown as Selection)
    fireEvent.keyDown(richSurface, { key: "/" })
    expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByTestId("slash-cat-structure"))
    fireEvent.mouseEnter(screen.getByTestId("slash-item-heading-2"))
    fireEvent.keyDown(richSurface, { key: "Enter" })
    expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()

    // offset=0 与非文本节点分支 + Escape 关闭
    selSpy.mockReturnValue({
      rangeCount: 1,
      isCollapsed: true,
      anchorNode: document.createElement("div"),
      anchorOffset: 0,
    } as unknown as Selection)
    fireEvent.keyDown(richSurface, { key: "/" })
    expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
    fireEvent.keyDown(richSurface, { key: "Escape" })
    expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()

    // offset=0 文本节点
    selSpy.mockReturnValue({
      rangeCount: 1,
      isCollapsed: true,
      anchorNode: wordNode,
      anchorOffset: 0,
    } as unknown as Selection)
    fireEvent.keyDown(richSurface, { key: "/" })
    expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Esc" }))
    expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()

    // 非折叠选区
    selSpy.mockReturnValue({
      rangeCount: 1,
      isCollapsed: false,
      anchorNode: wordNode,
      anchorOffset: 1,
    } as unknown as Selection)
    fireEvent.keyDown(richSurface, { key: "/" })
    expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
    fireEvent.keyDown(richSurface, { key: "Escape" })
    selSpy.mockRestore()

    // 等待真实编辑触发 markdownUpdated 200ms 防抖回调
    const onSaveCountBefore = onSave.mock.calls.length
    act(() => {
      insertTextIntoMilkdown(captured.editor!, "·防抖落盘")
    })
    await waitFor(
      () => {
        expect(onSave.mock.calls.length).toBeGreaterThan(onSaveCountBefore)
      },
      { timeout: 1000 },
    )
    expect(onChange).toHaveBeenCalled()

    view.unmount()
  })

  it("WYSIWYG readOnly 模式下正常挂载并忽略斜杠触发", async () => {
    const onSave = vi.fn()
    render(<MilkdownWysiwygEditor content="只读富文本" onSave={onSave} readOnly />)
    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })
    const richSurface = screen.getByTestId("milkdown-rich-surface")
    fireEvent.keyDown(richSurface, { key: "/" })
    expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()
    // readOnly 下按 Ctrl+S 不触发 onSave，且斜杠关闭时按 ArrowDown 早退
    fireEvent.keyDown(richSurface, { key: "s", ctrlKey: true })
    fireEvent.keyDown(richSurface, { key: "ArrowDown" })
    expect(onSave).not.toHaveBeenCalled()
  })

  it("WYSIWYG 实例未就绪时选择斜杠命令走降级插入（含换行与空文本分支）", () => {
    const onChangeNonEmpty = vi.fn()
    const v1 = render(
      <MilkdownWysiwygEditor
        content="第一段"
        onSave={vi.fn()}
        onChange={onChangeNonEmpty}
        defaultSurfaceMode="wysiwyg"
      />,
    )
    fireEvent.click(screen.getByTestId("milkdown-slash-trigger"))
    fireEvent.mouseDown(screen.getByTestId("slash-item-heading-2"))
    expect(onChangeNonEmpty).toHaveBeenCalledWith(expect.stringMatching(/^第一段\n/))
    v1.unmount()

    const onChangeEmpty = vi.fn()
    const v2 = render(
      <MilkdownWysiwygEditor
        content=""
        onSave={vi.fn()}
        onChange={onChangeEmpty}
        defaultSurfaceMode="wysiwyg"
      />,
    )
    fireEvent.click(screen.getByTestId("milkdown-slash-trigger"))
    fireEvent.mouseDown(screen.getByTestId("slash-item-heading-2"))
    expect(onChangeEmpty).toHaveBeenCalledWith(expect.not.stringMatching(/^\n/))
    v2.unmount()
  })

  it("WYSIWYG 与源码模式往返切换并保存时，[[wikilink]] 与 [[target|alias]] 100% 无损保留", async () => {
    const onSave = vi.fn()
    const initial = "主角 [[林渊]] 来到 [[world/sect|青云宗]]，并查阅 `[[code]]` 笔记。"
    const view = render(<MilkdownWysiwygEditor content={initial} onSave={onSave} />)

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    // 在 WYSIWYG 模式下追加正文并失焦触发保存
    act(() => {
      insertTextIntoMilkdown(captured.editor!, "新增一句")
    })
    act(() => {
      captured.editor!.action((ctx) => {
        const { listeners } = ctx.get(listenerCtx)
        for (const fn of listeners.blur) fn(ctx)
      })
    })

    expect(onSave).toHaveBeenCalledTimes(1)
    const saved = onSave.mock.calls[0]?.[0] ?? ""
    expect(saved).toContain("[[林渊]]")
    expect(saved).toContain("[[world/sect|青云宗]]")
    expect(saved).toContain("`[[code]]`")
    expect(saved).not.toContain("#qmai-wikilink:")

    // 切回 Markdown 源码模式应直接展示还原后的原始双链语法
    fireEvent.click(screen.getByTestId("milkdown-toggle-wysiwyg"))
    const textarea = screen.getByTestId("milkdown-editor-textarea") as HTMLTextAreaElement
    expect(textarea.value).toContain("[[林渊]]")
    expect(textarea.value).toContain("[[world/sect|青云宗]]")
    expect(textarea.value).not.toContain("#qmai-wikilink:")

    view.unmount()
  })

  it("ISSUE-195.4: WYSIWYG 与 Source 模式支持双 / 插入字面量 /、Esc 保留前文与中文 IME 过滤", async () => {
    const onSave = vi.fn()
    const view = render(<MilkdownWysiwygEditor content="原有正文 " onSave={onSave} />)

    await waitFor(() => {
      expect(captured.editor).not.toBeNull()
      expect(captured.editor?.status).toBe("Created")
    })

    const richSurface = screen.getByTestId("milkdown-rich-surface")
    const selSpy = mockWindowSelection(null)
    try {
      // 1) WYSIWYG：打开斜杠菜单后按 Esc，仅关闭菜单且不破坏已有非斜杠文本
      fireEvent.keyDown(richSurface, { key: "/" })
      expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
      fireEvent.keyDown(richSurface, { key: "Escape" })
      expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()
      let docText = ""
      captured.editor!.action((ctx) => {
        docText = ctx.get(editorViewCtx).state.doc.textContent
      })
      expect(docText).toContain("原有正文")

      // 2) WYSIWYG：双击 / 关闭菜单并向编辑器插入字面量 "/"
      fireEvent.keyDown(richSurface, { key: "/" })
      expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
      fireEvent.keyDown(richSurface, { key: "/" })
      expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()
      captured.editor!.action((ctx) => {
        docText = ctx.get(editorViewCtx).state.doc.textContent
      })
      expect(docText).toContain("/")

      // 3) WYSIWYG：中文 IME compositionEnd 与 Unicode 字符按键均可过滤斜杠命令
      fireEvent.keyDown(richSurface, { key: "/" })
      expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
      fireEvent.compositionEnd(richSurface, { data: "标题" })
      expect(screen.getByText("/标题")).toBeInTheDocument()
      expect(screen.getByTestId("slash-item-heading-1")).toBeInTheDocument()
      fireEvent.keyDown(richSurface, { key: "Backspace" })
      expect(screen.getByText("/标")).toBeInTheDocument()
      fireEvent.keyDown(richSurface, { key: "Backspace" })
      fireEvent.keyDown(richSurface, { key: "表" })
      fireEvent.keyDown(richSurface, { key: "格" })
      expect(screen.getByText("/表格")).toBeInTheDocument()
      expect(screen.getByTestId("slash-item-markdown-table")).toBeInTheDocument()
      fireEvent.keyDown(richSurface, { key: "Escape" })
      expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()
    } finally {
      selSpy.mockRestore()
    }

    // 4) Source 模式：双击 / 保留单个字面量 /、工具栏触发后按 / 插入字面量 /、Esc 保留前文、中文 IME 过滤
    fireEvent.click(screen.getByTestId("milkdown-toggle-wysiwyg"))
    const textarea = screen.getByTestId("milkdown-editor-textarea") as HTMLTextAreaElement

    fireEvent.change(textarea, { target: { value: "前文 /", selectionStart: 4 } })
    expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
    fireEvent.keyDown(textarea, { key: "/" })
    expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()
    expect(textarea.value).toBe("前文 /")

    fireEvent.change(textarea, { target: { value: "纯正文", selectionStart: 3 } })
    fireEvent.click(screen.getByTestId("milkdown-slash-trigger"))
    expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
    fireEvent.keyDown(textarea, { key: "/" })
    expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()
    expect(textarea.value).toBe("纯正文/")

    fireEvent.change(textarea, { target: { value: "保留前文 /标题", selectionStart: 8 } })
    fireEvent.compositionEnd(textarea)
    expect(screen.getByTestId("milkdown-slash-menu")).toBeInTheDocument()
    expect(screen.getByTestId("slash-item-heading-1")).toBeInTheDocument()
    fireEvent.keyDown(textarea, { key: "Escape" })
    expect(screen.queryByTestId("milkdown-slash-menu")).toBeNull()
    expect(textarea.value).toBe("保留前文 /标题")

    view.unmount()
  })

  it("#176.4: 支持 Ctrl+F/H 唤起 MilkdownFindReplaceBar 查找、高亮、单条替换与全部替换写回", () => {
    const onSave = vi.fn()
    const onChange = vi.fn()
    const view = render(
      <MilkdownWysiwygEditor
        content={"青云宗弟子林渊在青云宗山门前停步。"}
        onSave={onSave}
        onChange={onChange}
        defaultSurfaceMode="source"
      />,
    )
    const root = screen.getByTestId("milkdown-wysiwyg-editor")

    // Ctrl+F 打开查找条
    fireEvent.keyDown(root, { key: "f", ctrlKey: true })
    expect(screen.getByTestId("milkdown-find-replace-bar")).toBeInTheDocument()

    // 输入关键词并核验命中计数与高亮片段
    fireEvent.change(screen.getByTestId("milkdown-find-input"), { target: { value: "青云宗" } })
    expect(screen.getByTestId("milkdown-find-count").textContent).toContain("1")
    expect(screen.getByTestId("milkdown-find-count").textContent).toContain("2")
    expect(screen.getByTestId("milkdown-find-highlight")).toHaveTextContent("青云宗")

    // Ctrl+H 展开替换栏并执行单条替换
    fireEvent.keyDown(root, { key: "h", ctrlKey: true })
    fireEvent.change(screen.getByTestId("milkdown-replace-input"), { target: { value: "玄剑门" } })
    fireEvent.click(screen.getByTestId("milkdown-replace-one-btn"))
    expect(onChange).toHaveBeenLastCalledWith("玄剑门弟子林渊在青云宗山门前停步。")

    // 全部替换剩余命中
    fireEvent.click(screen.getByTestId("milkdown-replace-all-btn"))
    expect(onChange).toHaveBeenLastCalledWith("玄剑门弟子林渊在玄剑门山门前停步。")

    // Esc 关闭查找替换条
    fireEvent.keyDown(screen.getByTestId("milkdown-find-replace-bar"), { key: "Escape" })
    expect(screen.queryByTestId("milkdown-find-replace-bar")).toBeNull()

    view.unmount()
  })
})
