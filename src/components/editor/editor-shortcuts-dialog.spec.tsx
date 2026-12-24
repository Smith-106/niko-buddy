// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { EditorShortcutsDialog, useEditorShortcutsHotkey } from "./editor-shortcuts-dialog"

afterEach(() => cleanup())

function ShortcutsHarness() {
  const [open, setOpen] = useState(false)
  useEditorShortcutsHotkey({ onToggle: () => setOpen((prev) => !prev) })
  return (
    <div>
      <button type="button" data-testid="non-editable-btn">Outside</button>
      <input type="text" data-testid="plain-input" />
      <textarea data-testid="plain-textarea" />
      <div data-testid="editable-div" contentEditable suppressContentEditableWarning>
        <span data-testid="editable-child">rich</span>
      </div>
      <EditorShortcutsDialog open={open} onOpenChange={setOpen} />
    </div>
  )
}

describe("EditorShortcutsDialog & useEditorShortcutsHotkey", () => {
  it("opens via Shift+? outside editable fields, ignores Shift+? inside inputs/textareas/contentEditable, and supports Ctrl+/ anywhere", () => {
    render(<ShortcutsHarness />)
    expect(screen.queryByTestId("editor-shortcuts-dialog")).toBeNull()

    // 在 input / textarea / contentEditable 内按 Shift+? 不应弹窗
    fireEvent.keyDown(screen.getByTestId("plain-input"), { key: "?", shiftKey: true })
    fireEvent.keyDown(screen.getByTestId("plain-textarea"), { key: "?", shiftKey: true })
    fireEvent.keyDown(screen.getByTestId("editable-div"), { key: "?", shiftKey: true })
    fireEvent.keyDown(screen.getByTestId("editable-child"), { key: "?", shiftKey: true })
    expect(screen.queryByTestId("editor-shortcuts-dialog")).toBeNull()

    // IME 组合态忽略
    fireEvent.keyDown(screen.getByTestId("non-editable-btn"), { key: "?", shiftKey: true, keyCode: 229 })
    expect(screen.queryByTestId("editor-shortcuts-dialog")).toBeNull()

    // 非输入区按 Shift+? 打开弹窗，展示关键快捷键组
    fireEvent.keyDown(screen.getByTestId("non-editable-btn"), { key: "?", shiftKey: true })
    const dialog = screen.getByTestId("editor-shortcuts-dialog")
    expect(dialog).toBeTruthy()
    expect(dialog.textContent).toContain("Ctrl")
    expect(dialog.textContent).toContain("[[")
    expect(dialog.textContent).toContain("Draft-first")

    // 在 textarea 内按 Ctrl+/ 可关闭（以及再次打开）
    fireEvent.keyDown(screen.getByTestId("plain-textarea"), { key: "/", ctrlKey: true })
    expect(screen.queryByTestId("editor-shortcuts-dialog")).toBeNull()

    fireEvent.keyDown(screen.getByTestId("plain-textarea"), { key: "/", metaKey: true })
    expect(screen.getByTestId("editor-shortcuts-dialog")).toBeTruthy()
  })

  it("calls onToggle directly when Shift+? or Ctrl+/ is dispatched on window", () => {
    const onToggle = vi.fn()
    function Probe() {
      useEditorShortcutsHotkey({ onToggle })
      return null
    }
    render(<Probe />)
    fireEvent.keyDown(window, { key: "?", shiftKey: true })
    fireEvent.keyDown(window, { key: "/", ctrlKey: true })
    expect(onToggle).toHaveBeenCalledTimes(2)
  })
})
