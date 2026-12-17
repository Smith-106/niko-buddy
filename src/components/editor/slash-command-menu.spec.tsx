// @vitest-environment jsdom
import { useRef, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ChapterBodySelection, ChapterSelectionAction } from "@/lib/chapter-selection"
import { SlashCommandMenu } from "./slash-command-menu"
import { useEditorSlashCommands, useWritingAutocompleteOverlays } from "./use-editor-slash-commands"
import { EDITOR_SLASH_COMMANDS } from "./editor-slash-commands"

afterEach(() => cleanup())

function SlashHookHarness({
  initial = "",
  onSelectionAction,
  disabled = false,
}: {
  initial?: string
  onSelectionAction?: (action: ChapterSelectionAction, sel: ChapterBodySelection) => void
  disabled?: boolean
}) {
  const [value, setValue] = useState(initial)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const slash = useEditorSlashCommands({
    value,
    heading: "第一章",
    textareaRef,
    setValue,
    markDirty: vi.fn(),
    rebuild: vi.fn(),
    scheduleRaf: (_k, fn) => fn(),
    resize: vi.fn(),
    onSelectionAction,
    selectionActionDisabled: disabled,
  })

  return (
    <div>
      <textarea
        ref={textareaRef}
        data-testid="harness-textarea"
        value={value}
        onChange={(e) => {
          setValue(e.target.value)
          slash.syncFromTextarea(e.target.value, e.currentTarget)
        }}
        onKeyDown={(e) => {
          slash.handleKeyDown(e)
        }}
      />
      {slash.isOpen && slash.position ? (
        <SlashCommandMenu
          commands={slash.commands}
          activeIndex={slash.activeIndex}
          query={slash.query}
          position={slash.position}
          onSelect={slash.executeCommand}
          onHoverIndex={slash.setActiveIndex}
          onDismiss={slash.dismiss}
        />
      ) : null}
    </div>
  )
}

describe("SlashCommandMenu & useEditorSlashCommands", () => {
  it("渲染菜单、支持悬停/点击选中与外部点击关闭，空列表展示提示", () => {
    const onSelect = vi.fn()
    const onHover = vi.fn()
    const onDismiss = vi.fn()
    const { rerender } = render(
      <SlashCommandMenu
        commands={EDITOR_SLASH_COMMANDS.slice(0, 2)}
        activeIndex={0}
        query="s"
        position={{ left: 20, top: 40, placement: "above" }}
        onSelect={onSelect}
        onHoverIndex={onHover}
        onDismiss={onDismiss}
      />,
    )

    expect(screen.getByTestId("slash-command-menu")).toBeTruthy()
    const dialogueBtn = screen.getByTestId("slash-command-item-dialogue")
    fireEvent.mouseEnter(dialogueBtn)
    expect(onHover).toHaveBeenCalledWith(1)
    fireEvent.mouseDown(dialogueBtn)
    fireEvent.click(dialogueBtn)
    expect(onSelect).toHaveBeenCalledWith(EDITOR_SLASH_COMMANDS[1])

    // 外部 mousedown 关闭
    fireEvent.mouseDown(document.body)
    expect(onDismiss).toHaveBeenCalledTimes(1)

    rerender(
      <SlashCommandMenu
        commands={[]}
        activeIndex={0}
        query="nope"
        position={{ left: 20, top: 40, placement: "below" }}
        onSelect={onSelect}
        onHoverIndex={onHover}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.getByTestId("slash-command-empty")).toBeTruthy()
  })

  it("在 textarea 中输入 / 触发菜单，键盘上下选择并回车插入结构模板", () => {
    render(<SlashHookHarness />)
    const ta = screen.getByTestId("harness-textarea") as HTMLTextAreaElement

    fireEvent.change(ta, { target: { value: "/foreshadow", selectionStart: 11 } })
    ta.setSelectionRange(11, 11)
    fireEvent.change(ta, { target: { value: "/foreshadow", selectionStart: 11 } })
    expect(screen.getByTestId("slash-command-menu")).toBeTruthy()

    fireEvent.keyDown(ta, { key: "ArrowDown" })
    fireEvent.keyDown(ta, { key: "ArrowUp" })
    fireEvent.keyDown(ta, { key: "Enter" })

    expect(ta.value).toContain("<!-- 伏笔： -->")
    expect(screen.queryByTestId("slash-command-menu")).toBeNull()
  })

  it("支持 /polish 走 Draft-first onSelectionAction 回调，且 Escape 关闭浮层", () => {
    const onSelectionAction = vi.fn()
    render(<SlashHookHarness onSelectionAction={onSelectionAction} />)
    const ta = screen.getByTestId("harness-textarea") as HTMLTextAreaElement

    const draftText = "林渊推开雨夜的木门。\n\n/polish"
    fireEvent.change(ta, { target: { value: draftText, selectionStart: draftText.length } })
    expect(screen.getByTestId("slash-command-menu")).toBeTruthy()

    fireEvent.keyDown(ta, { key: "Tab" })
    expect(onSelectionAction).toHaveBeenCalledTimes(1)
    expect(onSelectionAction.mock.calls[0]![0]).toBe("polish")
    expect(onSelectionAction.mock.calls[0]![1].text).toBe("林渊推开雨夜的木门。")
    expect(ta.value).not.toContain("/polish")

    // Escape 关闭
    fireEvent.change(ta, { target: { value: "/scene", selectionStart: 6 } })
    expect(screen.getByTestId("slash-command-menu")).toBeTruthy()
    fireEvent.keyDown(ta, { key: "Escape" })
    expect(screen.queryByTestId("slash-command-menu")).toBeNull()

    // 空元素 / 非法输入不展开；无匹配命令时按 Enter 不拦截
    fireEvent.change(ta, { target: { value: "/zzzz", selectionStart: 5 } })
    expect(screen.getByTestId("slash-command-empty")).toBeTruthy()
    fireEvent.keyDown(ta, { key: "Enter" })
    expect(screen.getByTestId("slash-command-empty")).toBeTruthy()
    fireEvent.keyDown(ta, { key: "Escape" })
  })

  it("useWritingAutocompleteOverlays 统一代理 syncFromTextarea / handleKeyDown / dismissAll 与 AI 禁用保护", () => {
    const onSelectionAction = vi.fn()
    function OverlaysHarness() {
      const [value, setValue] = useState("")
      const textareaRef = useRef<HTMLTextAreaElement | null>(null)
      const overlays = useWritingAutocompleteOverlays({
        value,
        heading: "第一章",
        textareaRef,
        setValue,
        markDirty: vi.fn(),
        rebuild: vi.fn(),
        scheduleRaf: (_k, fn) => fn(),
        resize: vi.fn(),
        onSelectionAction,
        selectionActionDisabled: true,
      })
      return (
        <div>
          <textarea
            ref={textareaRef}
            data-testid="overlays-ta"
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              overlays.syncFromTextarea(e.target.value, e.currentTarget)
            }}
            onKeyDown={(e) => {
              overlays.handleKeyDown(e)
            }}
          />
          <button type="button" data-testid="overlays-null-sync" onClick={() => overlays.syncFromTextarea("/scene", null)}>
            null
          </button>
          <button type="button" data-testid="overlays-dismiss" onClick={() => overlays.dismissAll()}>
            dismiss
          </button>
          <button
            type="button"
            data-testid="overlays-exec-disabled-ai"
            onClick={() => overlays.slash.executeCommand(EDITOR_SLASH_COMMANDS.find((c) => c.id === "polish")!)}
          >
            exec-ai
          </button>
          {overlays.slash.isOpen ? <span data-testid="overlays-slash-open">open</span> : null}
        </div>
      )
    }

    render(<OverlaysHarness />)
    const ta = screen.getByTestId("overlays-ta") as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: "/scene", selectionStart: 6 } })
    expect(screen.getByTestId("overlays-slash-open")).toBeTruthy()

    // IME composing 期间不拦截键盘
    fireEvent.keyDown(ta, { key: "Enter", isComposing: true })
    expect(screen.getByTestId("overlays-slash-open")).toBeTruthy()

    // AI 禁用时点击执行 AI 命令直接安全关闭且不触发回调
    fireEvent.click(screen.getByTestId("overlays-exec-disabled-ai"))
    expect(onSelectionAction).not.toHaveBeenCalled()
    expect(screen.queryByTestId("overlays-slash-open")).toBeNull()

    // null sync 与 dismissAll 安全关闭
    fireEvent.change(ta, { target: { value: "/beat", selectionStart: 5 } })
    fireEvent.click(screen.getByTestId("overlays-null-sync"))
    expect(screen.queryByTestId("overlays-slash-open")).toBeNull()
    fireEvent.change(ta, { target: { value: "/beat", selectionStart: 5 } })
    fireEvent.click(screen.getByTestId("overlays-dismiss"))
    expect(screen.queryByTestId("overlays-slash-open")).toBeNull()
  })
})
