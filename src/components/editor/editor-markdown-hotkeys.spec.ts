// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import { handleMarkdownFormatKeyDown, type MarkdownFormatHotkeyParams } from "./editor-markdown-hotkeys"

function makeHarness(initial: string, selStart: number, selEnd: number) {
  const textarea = document.createElement("textarea")
  textarea.value = initial
  textarea.selectionStart = selStart
  textarea.selectionEnd = selEnd
  document.body.appendChild(textarea)

  const valueRef = { current: initial }
  const headingRef = { current: "# 第1章" }
  const suppressNextChangeRef = { current: false }
  const setValue = vi.fn((next: string) => {
    valueRef.current = next
  })
  const markDirty = vi.fn()
  const rebuild = vi.fn()
  const recordSnapshot = vi.fn()
  const resize = vi.fn()
  const rafTasks: Array<() => void> = []
  const scheduleRaf = vi.fn((_key, task: () => void) => {
    rafTasks.push(task)
    return () => {}
  })

  const params: MarkdownFormatHotkeyParams = {
    textareaRef: { current: textarea },
    headingRef,
    valueRef,
    setValue,
    markDirty,
    rebuild,
    recordSnapshot,
    suppressNextChangeRef,
    scheduleRaf,
    resize,
  }

  const fire = (
    key: string,
    opts: {
      ctrlKey?: boolean
      metaKey?: boolean
      shiftKey?: boolean
      altKey?: boolean
      isComposing?: boolean
      keyCode?: number
    } = {},
  ) => {
    const preventDefault = vi.fn()
    const event = {
      key,
      keyCode: opts.keyCode ?? 0,
      ctrlKey: opts.ctrlKey ?? true,
      metaKey: opts.metaKey ?? false,
      shiftKey: opts.shiftKey ?? false,
      altKey: opts.altKey ?? false,
      currentTarget: textarea,
      preventDefault,
      nativeEvent: {
        isComposing: opts.isComposing ?? false,
        keyCode: opts.keyCode ?? 0,
      },
    } as unknown as ReactKeyboardEvent<HTMLTextAreaElement>
    const handled = handleMarkdownFormatKeyDown(event, params)
    while (rafTasks.length > 0) rafTasks.shift()?.()
    return { handled, preventDefault }
  }

  return {
    textarea,
    valueRef,
    setValue,
    markDirty,
    rebuild,
    recordSnapshot,
    resize,
    fire,
    cleanup: () => textarea.remove(),
  }
}

describe("handleMarkdownFormatKeyDown", () => {
  it("toggles **bold** wrap and immediate unwrap around selection and records forced undo snapshot", () => {
    const h = makeHarness("前面重要后面", 2, 4)
    try {
      const r1 = h.fire("b")
      expect(r1.handled).toBe(true)
      expect(r1.preventDefault).toHaveBeenCalledTimes(1)
      expect(h.textarea.value).toBe("前面**重要**后面")
      expect(h.textarea.selectionStart).toBe(4)
      expect(h.textarea.selectionEnd).toBe(6)
      expect(h.recordSnapshot).toHaveBeenCalledWith(
        { value: "前面重要后面", start: 2, end: 4 },
        { forceCommit: true },
      )
      expect(h.markDirty).toHaveBeenCalledTimes(1)
      expect(h.rebuild).toHaveBeenCalledWith("# 第1章", "前面**重要**后面")
      expect(h.resize).toHaveBeenCalledTimes(1)

      // 连续再按 Ctrl+B 应立即取消包裹（选区外紧邻 **）
      const r2 = h.fire("B")
      expect(r2.handled).toBe(true)
      expect(h.textarea.value).toBe("前面重要后面")
      expect(h.textarea.selectionStart).toBe(2)
      expect(h.textarea.selectionEnd).toBe(4)
    } finally {
      h.cleanup()
    }
  })

  it("unwraps **bold** when markers are included inside selection via Cmd+B", () => {
    const h = makeHarness("a **word** b", 2, 10)
    try {
      const res = h.fire("b", { ctrlKey: false, metaKey: true })
      expect(res.handled).toBe(true)
      expect(h.textarea.value).toBe("a word b")
      expect(h.textarea.selectionStart).toBe(2)
      expect(h.textarea.selectionEnd).toBe(6)
    } finally {
      h.cleanup()
    }
  })

  it("inserts and removes empty marker pair at collapsed caret", () => {
    const h = makeHarness("你好世界", 2, 2)
    try {
      expect(h.fire("b").handled).toBe(true)
      expect(h.textarea.value).toBe("你好****世界")
      expect(h.textarea.selectionStart).toBe(4)
      expect(h.textarea.selectionEnd).toBe(4)

      // 在空配对 `**|**` 内再按 Ctrl+B 移除空标记
      expect(h.fire("b").handled).toBe(true)
      expect(h.textarea.value).toBe("你好世界")
      expect(h.textarea.selectionStart).toBe(2)
      expect(h.textarea.selectionEnd).toBe(2)

      // 斜体空配对 `*` 插入与撤销
      expect(h.fire("i").handled).toBe(true)
      expect(h.textarea.value).toBe("你好**世界")
      expect(h.textarea.selectionStart).toBe(3)
      expect(h.fire("i").handled).toBe(true)
      expect(h.textarea.value).toBe("你好世界")
      expect(h.textarea.selectionStart).toBe(2)
    } finally {
      h.cleanup()
    }
  })

  it("toggles *italic* accurately without colliding with **bold** and supports ***bold+italic***", () => {
    const h = makeHarness("a **bold** b", 4, 8)
    try {
      // 选区外是 `**bold**`（仅加粗，非斜体）→ Ctrl+I 叠加斜体为 `***bold***`
      expect(h.fire("i").handled).toBe(true)
      expect(h.textarea.value).toBe("a ***bold*** b")
      expect(h.textarea.selectionStart).toBe(5)
      expect(h.textarea.selectionEnd).toBe(9)

      // 再次 Ctrl+I 仅剥离外层斜体 `*`，保留 `**bold**`
      expect(h.fire("i").handled).toBe(true)
      expect(h.textarea.value).toBe("a **bold** b")
      expect(h.textarea.selectionStart).toBe(4)
      expect(h.textarea.selectionEnd).toBe(8)

      // 选中整个 `**bold**` 按 Ctrl+I 同样叠加斜体，再选中 `***bold***` 按 Ctrl+I 剥离斜体
      h.textarea.setSelectionRange(2, 10)
      expect(h.fire("i").handled).toBe(true)
      expect(h.textarea.value).toBe("a ***bold*** b")
      h.textarea.setSelectionRange(2, 12)
      expect(h.fire("i").handled).toBe(true)
      expect(h.textarea.value).toBe("a **bold** b")
    } finally {
      h.cleanup()
    }
  })

  it("ignores IME composition, alt/shift modifiers, missing ctrl/meta, and non-b/i keys", () => {
    const h = makeHarness("正文", 0, 2)
    try {
      expect(h.fire("b", { isComposing: true }).handled).toBe(false)
      expect(h.fire("b", { keyCode: 229 }).handled).toBe(false)
      expect(h.fire("b", { ctrlKey: false, metaKey: false }).handled).toBe(false)
      expect(h.fire("b", { altKey: true }).handled).toBe(false)
      expect(h.fire("b", { shiftKey: true }).handled).toBe(false)
      expect(h.fire("u").handled).toBe(false)
      expect(h.textarea.value).toBe("正文")
      expect(h.recordSnapshot).not.toHaveBeenCalled()
    } finally {
      h.cleanup()
    }
  })
})
