// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom
import { useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { PaperTypographyPopover } from "./paper-typography-popover"
import { useEditorTypography } from "./use-editor-typography"
import { useEditorTypographyStore } from "@/stores/editor-typography-store"

beforeEach(() => {
  localStorage.clear()
  useEditorTypographyStore.getState().resetTypography()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function EditorTypographyHarness({
  initialProjectPath = "D:/books/alpha",
  initialFilePath = "chapters/001.md",
  initialText = "第一行\n第二行\n第三行\n第四行\n第五行",
  targetChars = 2000,
  onScrollTo,
}: {
  initialProjectPath?: string
  initialFilePath?: string
  initialText?: string
  targetChars?: number
  onScrollTo?: (options: ScrollToOptions) => void
}) {
  const [projectPath, setProjectPath] = useState(initialProjectPath)
  const [filePath, setFilePath] = useState(initialFilePath)
  const [text, setText] = useState(initialText)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)

  const ctrl = useEditorTypography({
    projectPath,
    filePath,
    text,
    textareaRef,
    scrollContainerRef,
    targetChars,
  })

  return (
    <div>
      <button
        type="button"
        data-testid="switch-book-btn"
        onClick={() => {
          setProjectPath("D:/books/beta")
          setFilePath("chapters/001.md")
          setText("另一本书的新正文内容，超过三十字也不会误计为手打净增测试文本。")
        }}
      >
        switch
      </button>
      <div
        ref={(node) => {
          scrollContainerRef.current = node
          if (node && onScrollTo) {
            Object.defineProperty(node, "clientHeight", { value: 400, configurable: true })
            node.scrollTo = onScrollTo as typeof node.scrollTo
          }
        }}
        data-testid="scroll-container"
        style={{ overflowY: "auto", height: "400px" }}
      >
        <div data-testid="paper-sheet" style={ctrl.paperSheetStyle}>
          <textarea
            ref={textareaRef}
            data-testid="writing-textarea"
            value={text}
            style={ctrl.paperTextareaStyle}
            onChange={(e) => setText(e.target.value)}
            onCompositionStart={ctrl.editorEventHandlers.onCompositionStart}
            onCompositionEnd={ctrl.editorEventHandlers.onCompositionEnd}
            onKeyDown={ctrl.editorEventHandlers.onKeyDown}
            onKeyUp={ctrl.editorEventHandlers.onKeyUp}
            onPaste={ctrl.editorEventHandlers.onPaste}
          />
        </div>
      </div>
      <PaperTypographyPopover
        dailyNetWords={ctrl.dailyNetWords}
        chapterGoal={ctrl.chapterGoal}
        isImePaused={ctrl.isImePaused}
      />
    </div>
  )
}

describe("PaperTypographyPopover & useEditorTypography", () => {
  it("updates paper CSS variables live from popover controls and resets cleanly", () => {
    render(<EditorTypographyHarness />)

    const sheet = screen.getByTestId("paper-sheet")
    expect(sheet.style.getPropertyValue("--paper-font-size")).toBe("17px")
    expect(sheet.style.getPropertyValue("--paper-max-width")).toBe("840px")

    // 打开浮层并调整预设、字号、首行缩进与版心宽度
    fireEvent.click(screen.getByTestId("paper-typography-trigger"))
    expect(screen.getByTestId("paper-typography-popover")).toBeTruthy()

    fireEvent.click(screen.getByTestId("paper-preset-print-book"))
    expect(sheet.style.getPropertyValue("--paper-font-size")).toBe("18px")
    expect(sheet.style.getPropertyValue("--paper-first-line-indent")).toBe("2em")
    expect(sheet.style.getPropertyValue("--paper-max-width")).toBe("720px")
    expect(sheet.style.getPropertyValue("--paper-font-family")).toContain("Source Han Serif SC")

    fireEvent.change(screen.getByTestId("paper-font-size-slider"), { target: { value: "22" } })
    expect(sheet.style.getPropertyValue("--paper-font-size")).toBe("22px")

    fireEvent.click(screen.getByTestId("paper-font-kai"))
    expect(sheet.style.getPropertyValue("--paper-font-family")).toContain("Kaiti SC")

    // 重置恢复默认
    fireEvent.click(screen.getByTestId("paper-typography-reset"))
    expect(sheet.style.getPropertyValue("--paper-font-size")).toBe("17px")
    expect(sheet.style.getPropertyValue("--paper-max-width")).toBe("840px")

    // Escape 关闭浮层
    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByTestId("paper-typography-popover")).toBeNull()
  })

  it("centers caret in typewriter mode and strictly pauses scrolling during IME composition", () => {
    const scrollToSpy = vi.fn()
    const multiLineText = Array.from({ length: 30 }, (_, idx) => `第${idx + 1}行正文内容`).join("\n")
    render(<EditorTypographyHarness initialText={multiLineText} onScrollTo={scrollToSpy} />)

    fireEvent.click(screen.getByTestId("paper-typography-trigger"))
    fireEvent.click(screen.getByTestId("paper-typewriter-toggle"))

    const textarea = screen.getByTestId("writing-textarea") as HTMLTextAreaElement
    textarea.setSelectionRange(multiLineText.length, multiLineText.length)

    // 正常按键触发打字机居中滚动
    scrollToSpy.mockClear()
    fireEvent.keyUp(textarea, { key: "a", keyCode: 65 })
    expect(scrollToSpy).toHaveBeenCalledTimes(1)
    const callArg = scrollToSpy.mock.calls[0]?.[0] as ScrollToOptions
    expect(typeof callArg.top).toBe("number")
    expect((callArg.top ?? 0) > 0).toBe(true)

    // IME 组合期间（compositionStart + keyCode 229）：严格禁止调用 scrollTo
    scrollToSpy.mockClear()
    fireEvent.compositionStart(textarea)
    fireEvent.keyDown(textarea, { key: "Process", keyCode: 229 })
    fireEvent.keyUp(textarea, { key: "Process", keyCode: 229 })
    expect(scrollToSpy).not.toHaveBeenCalled()
    expect(screen.getByTestId("paper-typewriter-status-hint").textContent).toContain("暂停滚动")

    // compositionEnd 结束组合后恢复居中滚动并一次性记账上屏字数
    fireEvent.change(textarea, { target: { value: `${multiLineText}剑气纵横` } })
    expect(scrollToSpy).not.toHaveBeenCalled()
    fireEvent.compositionEnd(textarea)
    expect(scrollToSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("writing-daily-net-words").textContent).toContain("+4")
  })

  it("tracks real manual net words, excludes pastes, and isolates counts across projects", () => {
    render(<EditorTypographyHarness initialText="起手五字。" targetChars={100} />)

    const textarea = screen.getByTestId("writing-textarea") as HTMLTextAreaElement
    expect(screen.getByTestId("writing-daily-net-words").textContent).toContain("0")
    expect(screen.getByTestId("writing-chapter-goal-progress").textContent).toBe("5/100 (5%)")

    // 手打新增 5 字
    fireEvent.change(textarea, { target: { value: "起手五字。再写五字。" } })
    expect(screen.getByTestId("writing-daily-net-words").textContent).toContain("+5")
    expect(screen.getByTestId("writing-chapter-goal-progress").textContent).toBe("10/100 (10%)")

    // 剪贴板粘贴 8 字：章节总字数增加，但今日手打净增保持 +5 不虚增
    fireEvent.paste(textarea)
    fireEvent.change(textarea, { target: { value: "起手五字。再写五字。粘贴进来的内容。" } })
    expect(screen.getByTestId("writing-daily-net-words").textContent).toContain("+5")
    expect(screen.getByTestId("writing-chapter-goal-progress").textContent).toBe("18/100 (18%)")

    // 切书到 beta：不把全文切换误计为手打净增，且 beta 独立从 0 开始
    fireEvent.click(screen.getByTestId("switch-book-btn"))
    expect(screen.getByTestId("writing-daily-net-words").textContent).toContain("0")
  })

  it("#209-3: measures soft-wrapped caret Y via hidden mirror div instead of counting newlines", () => {
    const scrollToSpy = vi.fn()
    // 零换行的长中文段落，软折行后光标位于视觉第 8 行（约 256px）
    const singleLongParagraph = "青云山巅雾气缭绕少年负剑而立远眺万丈绝壁".repeat(12)
    render(<EditorTypographyHarness initialText={singleLongParagraph} onScrollTo={scrollToSpy} />)

    fireEvent.click(screen.getByTestId("paper-typography-trigger"))
    fireEvent.click(screen.getByTestId("paper-typewriter-toggle"))

    const origGetBcr = HTMLElement.prototype.getBoundingClientRect
    const bcrSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.tagName === "SPAN" && this.parentElement?.getAttribute("data-qmai-caret-mirror") === "true") {
        return {
          x: 0,
          y: 360,
          top: 360,
          left: 120,
          right: 120,
          bottom: 392,
          width: 0,
          height: 32,
          toJSON: () => ({}),
        } as DOMRect
      }
      if (this.getAttribute("data-qmai-caret-mirror") === "true") {
        return {
          x: -9999,
          y: 0,
          top: 0,
          left: -9999,
          right: -9399,
          bottom: 420,
          width: 600,
          height: 420,
          toJSON: () => ({}),
        } as DOMRect
      }
      return origGetBcr.call(this)
    })

    try {
      const textarea = screen.getByTestId("writing-textarea") as HTMLTextAreaElement
      textarea.setSelectionRange(singleLongParagraph.length, singleLongParagraph.length)
      scrollToSpy.mockClear()
      fireEvent.keyUp(textarea, { key: "a", keyCode: 65 })

      // 360 - 400/2 + 32/2 = 176（若按 \n 数行会错误算出 0）
      expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ top: 176 }))
    } finally {
      bcrSpy.mockRestore()
    }
  })

  it("#209-4: ignores async chapter-switch frame race where filePath updates one frame before text", () => {
    function AsyncSwitchHarness() {
      const [filePath, setFilePath] = useState("chapters/001.md")
      const [text, setText] = useState("第一章五十个字的旧正文内容用来模拟切章时异步读盘的帧差场景测试文本。")
      const ctrl = useEditorTypography({
        projectPath: "D:/books/async-race",
        filePath,
        text,
      })
      return (
        <div>
          <button type="button" data-testid="step1-switch-path" onClick={() => setFilePath("chapters/002.md")}>
            step1
          </button>
          <button type="button" data-testid="step2-hydrate-text" onClick={() => setText("第二章十个字新正文。")}>
            step2
          </button>
          <button
            type="button"
            data-testid="step3-type-manual"
            onClick={() => setText("第二章十个字新正文。再手打五字")}
          >
            step3
          </button>
          <span data-testid="async-net-words">{ctrl.dailyNetWords.netWords}</span>
        </div>
      )
    }

    render(<AsyncSwitchHarness />)
    expect(screen.getByTestId("async-net-words").textContent).toBe("0")

    // Frame 1: filePath 先切换，text 仍残留旧章
    fireEvent.click(screen.getByTestId("step1-switch-path"))
    expect(screen.getByTestId("async-net-words").textContent).toBe("0")

    // Frame 2: 下一帧新章短正文到达，绝不可被记为负数删改
    fireEvent.click(screen.getByTestId("step2-hydrate-text"))
    expect(screen.getByTestId("async-net-words").textContent).toBe("0")

    // 之后正常手打 5 字仍准确累加
    fireEvent.click(screen.getByTestId("step3-type-manual"))
    expect(screen.getByTestId("async-net-words").textContent).toBe("5")
  })
})
