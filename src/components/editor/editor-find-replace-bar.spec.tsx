// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom
import { useRef, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { EditorFindReplaceBar, useEditorFindReplace } from "./editor-find-replace-bar"
import type { RecordSnapshotOptions, WritingUndoSnapshot } from "./writing-undo-history"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function FindReplaceHarness({
  initialBody,
  onRecordSnapshot,
  onScrollToRange,
  onRebuild,
}: {
  initialBody: string
  onRecordSnapshot: (snap: WritingUndoSnapshot, opts?: RecordSnapshotOptions) => void
  onScrollToRange: (ta: HTMLTextAreaElement, text: string, start: number, end: number) => void
  onRebuild: (heading: string, body: string) => void
}) {
  const [value, setValue] = useState(initialBody)
  const valueRef = useRef(initialBody)
  valueRef.current = value
  const headingRef = useRef("# 第1章")
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const suppressNextChangeRef = useRef(false)

  const controller = useEditorFindReplace({
    value,
    textareaRef,
    headingRef,
    valueRef,
    setValue,
    markDirty: vi.fn(),
    rebuild: onRebuild,
    recordSnapshot: onRecordSnapshot,
    suppressNextChangeRef,
    scheduleRaf: (_key, task) => {
      task()
      return () => {}
    },
    resize: vi.fn(),
    scrollToRange: onScrollToRange,
  })

  return (
    <div>
      <EditorFindReplaceBar controller={controller} />
      <textarea
        ref={textareaRef}
        data-testid="harness-textarea"
        value={value}
        onChange={(e) => {
          if (suppressNextChangeRef.current) return
          valueRef.current = e.target.value
          setValue(e.target.value)
        }}
        onKeyDown={(e) => {
          controller.handleTextareaKeyDown(e)
        }}
      />
    </div>
  )
}

describe("EditorFindReplaceBar & useEditorFindReplace", () => {
  it("opens on Ctrl+F with selected single-line query, toggles case-sensitive & navigates Prev/Next, and restores focus on Esc", () => {
    const onRecordSnapshot = vi.fn()
    const onScrollToRange = vi.fn()
    const onRebuild = vi.fn()
    render(
      <FindReplaceHarness
        initialBody="Sword and sword and SWORD"
        onRecordSnapshot={onRecordSnapshot}
        onScrollToRange={onScrollToRange}
        onRebuild={onRebuild}
      />,
    )

    const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement
    textarea.focus()
    textarea.setSelectionRange(0, 5) // "Sword"

    // IME 组合态 Ctrl+F 不应打开
    fireEvent.keyDown(textarea, { key: "f", ctrlKey: true, keyCode: 229 })
    expect(screen.queryByTestId("editor-find-replace-bar")).toBeNull()

    fireEvent.keyDown(textarea, { key: "f", ctrlKey: true })
    expect(screen.getByTestId("editor-find-replace-bar")).toBeTruthy()
    expect(screen.queryByTestId("find-replace-replacement-input")).toBeNull()

    const queryInput = screen.getByTestId("find-replace-query-input") as HTMLInputElement
    expect(queryInput.value).toBe("Sword")
    expect(screen.getByTestId("find-replace-count").textContent).toBe("1 / 3")

    // Next (Enter) -> 2 / 3; Prev (Shift+Enter) -> 1 / 3
    fireEvent.keyDown(queryInput, { key: "Enter" })
    expect(screen.getByTestId("find-replace-count").textContent).toBe("2 / 3")
    expect(onScrollToRange).toHaveBeenLastCalledWith(textarea, "Sword and sword and SWORD", 10, 15)

    fireEvent.keyDown(queryInput, { key: "Enter", shiftKey: true })
    expect(screen.getByTestId("find-replace-count").textContent).toBe("1 / 3")
    expect(onScrollToRange).toHaveBeenLastCalledWith(textarea, "Sword and sword and SWORD", 0, 5)

    // 区分大小写 Aa -> 仅匹配 "Sword" (1 / 1)
    fireEvent.click(screen.getByTestId("find-replace-case-btn"))
    expect(screen.getByTestId("find-replace-count").textContent).toBe("1 / 1")

    // Escape 关闭并恢复焦点到 textarea
    fireEvent.keyDown(queryInput, { key: "Escape" })
    expect(screen.queryByTestId("editor-find-replace-bar")).toBeNull()
    expect(document.activeElement).toBe(textarea)
  })

  it("opens replace row on Ctrl+H, handles Replace Current and Replace All with forced undo snapshots", () => {
    const onRecordSnapshot = vi.fn()
    const onScrollToRange = vi.fn()
    const onRebuild = vi.fn()
    render(
      <FindReplaceHarness
        initialBody="林渊拔剑，林渊出招，林渊收鞘。"
        onRecordSnapshot={onRecordSnapshot}
        onScrollToRange={onScrollToRange}
        onRebuild={onRebuild}
      />,
    )

    const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: "h", ctrlKey: true })
    const queryInput = screen.getByTestId("find-replace-query-input")
    const replaceInput = screen.getByTestId("find-replace-replacement-input")

    fireEvent.change(queryInput, { target: { value: "林渊" } })
    fireEvent.change(replaceInput, { target: { value: "陆沉" } })
    expect(screen.getByTestId("find-replace-count").textContent).toBe("1 / 3")

    // 替换当前命中（第 1 处）
    fireEvent.click(screen.getByTestId("find-replace-one-btn"))
    expect(textarea.value).toBe("陆沉拔剑，林渊出招，林渊收鞘。")
    expect(onRecordSnapshot).toHaveBeenCalledTimes(1)
    expect(onRecordSnapshot).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: "林渊拔剑，林渊出招，林渊收鞘。" }),
      { forceCommit: true },
    )
    expect(screen.getByTestId("find-replace-count").textContent).toBe("1 / 2")

    // 全部替换剩余命中（单次强制撤销快照）
    fireEvent.click(screen.getByTestId("find-replace-all-btn"))
    expect(textarea.value).toBe("陆沉拔剑，陆沉出招，陆沉收鞘。")
    expect(onRecordSnapshot).toHaveBeenCalledTimes(2)
    expect(onRecordSnapshot).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: "陆沉拔剑，林渊出招，林渊收鞘。" }),
      { forceCommit: true },
    )
    expect(screen.getByTestId("find-replace-count").textContent).toBe("0 / 0")
  })

  it("supports regex capture replacement, guards zero-length regex, and surfaces invalid regex error without throwing", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    render(
      <FindReplaceHarness
        initialBody="第1章 第2章"
        onRecordSnapshot={vi.fn()}
        onScrollToRange={vi.fn()}
        onRebuild={vi.fn()}
      />,
    )

    const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: "h", metaKey: true })
    fireEvent.click(screen.getByTestId("find-replace-regex-btn"))

    const queryInput = screen.getByTestId("find-replace-query-input")
    const replaceInput = screen.getByTestId("find-replace-replacement-input")

    // 非法正则 -> 优雅报错、不抛出、记录 console.warn
    fireEvent.change(queryInput, { target: { value: "[unclosed" } })
    expect(screen.getByTestId("find-replace-regex-error").getAttribute("role")).toBe("alert")
    expect(screen.getByTestId("find-replace-count").textContent).toBe("0 / 0")
    expect(warnSpy).toHaveBeenCalled()

    // 零宽正则不死循环
    fireEvent.change(queryInput, { target: { value: "(?=第)" } })
    expect(screen.queryByTestId("find-replace-regex-error")).toBeNull()
    expect(screen.getByTestId("find-replace-count").textContent).toBe("1 / 2")

    // 正则捕获组全部替换
    fireEvent.change(queryInput, { target: { value: "第(\\d+)章" } })
    fireEvent.change(replaceInput, { target: { value: "Chapter $1" } })
    fireEvent.click(screen.getByTestId("find-replace-all-btn"))
    expect(textarea.value).toBe("Chapter 1 Chapter 2")
  })
})
