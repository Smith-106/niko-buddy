// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom
import { useRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ChapterBodySelection, ChapterSelectionAction } from "@/lib/chapter-selection"
import { EditorInlineAiBar, useEditorInlineAi, type SelectionTransformOptions } from "./editor-inline-ai-bar"

afterEach(() => cleanup())

function InlineAiHarness({
  initialBody = "他握紧长剑，凝视着雨夜中的黑影。",
  disabled = false,
  onSelectionAction,
}: {
  initialBody?: string
  disabled?: boolean
  onSelectionAction?: (
    action: ChapterSelectionAction,
    selection: ChapterBodySelection,
    options?: SelectionTransformOptions,
  ) => void
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const valueRef = useRef(initialBody)

  const controller = useEditorInlineAi({
    textareaRef,
    valueRef,
    selection: null,
    toolbarPosition: null,
    selectionActionDisabled: disabled,
    onSelectionAction,
    computeSelectionPosition: () => ({ top: 120, left: 240, placement: "above" }),
  })

  return (
    <div>
      <button
        type="button"
        data-testid="open-via-toolbar"
        onClick={() =>
          controller.openForSelection(
            { start: 0, end: 5, text: initialBody.slice(0, 5), bodySnapshot: initialBody },
            { top: 100, left: 200, placement: "below" },
          )
        }
      >
        Open
      </button>
      <textarea
        ref={textareaRef}
        data-testid="inline-ai-textarea"
        defaultValue={initialBody}
        onKeyDown={(e) => {
          controller.handleTextareaKeyDown(e)
        }}
      />
      <EditorInlineAiBar controller={controller} disabled={disabled} />
    </div>
  )
}

describe("EditorInlineAiBar & useEditorInlineAi", () => {
  it("opens via Ctrl+Shift+K when prose is selected, submits custom instruction strictly Draft-first without mutating textarea", () => {
    const onSelectionAction = vi.fn()
    render(<InlineAiHarness onSelectionAction={onSelectionAction} />)

    const textarea = screen.getByTestId("inline-ai-textarea") as HTMLTextAreaElement
    const originalBody = textarea.value

    // 无选区按 Ctrl+Shift+K 不弹出
    textarea.focus()
    textarea.setSelectionRange(2, 2)
    fireEvent.keyDown(textarea, { key: "K", ctrlKey: true, shiftKey: true })
    expect(screen.queryByTestId("editor-inline-ai-bar")).toBeNull()

    // 选中有效正文后按 Ctrl+Shift+K 弹出自由指令栏
    textarea.setSelectionRange(0, 5)
    fireEvent.keyDown(textarea, { key: "K", ctrlKey: true, shiftKey: true })

    const bar = screen.getByTestId("editor-inline-ai-bar")
    expect(bar.getAttribute("role")).toBe("dialog")
    expect(bar.textContent).toContain("Draft-first")

    const input = screen.getByTestId("inline-ai-instruction-input") as HTMLInputElement
    const submitBtn = screen.getByTestId("inline-ai-submit-btn") as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    fireEvent.change(input, { target: { value: "改成对话驱动并加快节奏" } })
    expect(submitBtn.disabled).toBe(false)

    // IME 组合中 Enter 不提前提交
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    expect(onSelectionAction).not.toHaveBeenCalled()

    // 正常 Enter 提交，触发 Draft-first 回调且正文零直接改写
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onSelectionAction).toHaveBeenCalledTimes(1)
    expect(onSelectionAction).toHaveBeenCalledWith(
      "polish",
      {
        start: 0,
        end: 5,
        text: "他握紧长剑",
        bodySnapshot: originalBody,
      },
      { customInstruction: "改成对话驱动并加快节奏" },
    )
    expect(textarea.value).toBe(originalBody)
    expect(screen.queryByTestId("editor-inline-ai-bar")).toBeNull()
  })

  it("supports preset instruction chips and closes with focus restored on Escape/Cancel", () => {
    const onSelectionAction = vi.fn()
    render(<InlineAiHarness onSelectionAction={onSelectionAction} />)

    const textarea = screen.getByTestId("inline-ai-textarea") as HTMLTextAreaElement
    fireEvent.click(screen.getByTestId("open-via-toolbar"))
    expect(screen.getByTestId("editor-inline-ai-bar")).toBeTruthy()

    // Escape 关闭并恢复焦点到 textarea，且不触发改写
    fireEvent.keyDown(screen.getByTestId("inline-ai-instruction-input"), { key: "Escape" })
    expect(screen.queryByTestId("editor-inline-ai-bar")).toBeNull()
    expect(document.activeElement).toBe(textarea)
    expect(onSelectionAction).not.toHaveBeenCalled()

    // 再次打开并点击快捷预设芯片
    fireEvent.click(screen.getByTestId("open-via-toolbar"))
    const tensionChip = screen.getByText("增强压迫感")
    fireEvent.mouseDown(tensionChip)
    fireEvent.click(tensionChip)
    expect(onSelectionAction).toHaveBeenCalledWith(
      "polish",
      expect.objectContaining({ text: "他握紧长剑" }),
      { customInstruction: "增强压迫感" },
    )
  })

  it("does not open when disabled", () => {
    const onSelectionAction = vi.fn()
    render(<InlineAiHarness disabled onSelectionAction={onSelectionAction} />)
    const textarea = screen.getByTestId("inline-ai-textarea") as HTMLTextAreaElement
    textarea.setSelectionRange(0, 5)
    fireEvent.keyDown(textarea, { key: "K", metaKey: true, shiftKey: true })
    expect(screen.queryByTestId("editor-inline-ai-bar")).toBeNull()
  })
})
