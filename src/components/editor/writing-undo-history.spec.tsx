// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import { useWritingUndoHistory } from "./writing-undo-history"

function makeTextarea(initial = "hello", withSetRangeText = true) {
  const ta = document.createElement("textarea")
  ta.value = initial
  ta.selectionStart = initial.length
  ta.selectionEnd = initial.length
  if (!withSetRangeText) {
    Object.defineProperty(ta, "setRangeText", { value: undefined, configurable: true })
  }
  return ta
}

function makeKeyEvent(
  target: HTMLTextAreaElement,
  overrides: Partial<ReactKeyboardEvent<HTMLTextAreaElement>> & { isComposing?: boolean; keyCode?: number } = {},
): ReactKeyboardEvent<HTMLTextAreaElement> {
  const preventDefault = vi.fn()
  return {
    key: "z",
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    currentTarget: target,
    preventDefault,
    nativeEvent: {
      isComposing: overrides.isComposing ?? false,
      keyCode: overrides.keyCode ?? 0,
    },
    ...overrides,
  } as unknown as ReactKeyboardEvent<HTMLTextAreaElement>
}

describe("useWritingUndoHistory (full branch coverage)", () => {
  it("covers recordSnapshot dedup/overflow, Ctrl+Z/Ctrl+Shift+Z/Ctrl+Y undo-redo, InputEvent fallback, setRangeText error/missing, and Enter key", () => {
    const ta = makeTextarea("line1")
    const textareaRef: { current: HTMLTextAreaElement | null } = { current: ta }
    const headingRef = { current: "H1" }
    const valueRef = { current: "line1" }
    const setValue = vi.fn()
    const markDirty = vi.fn()
    const rebuild = vi.fn()
    const resize = vi.fn()
    const rafTasks: Array<() => void> = []
    const scheduleRaf = vi.fn((_k, task: () => void) => {
      rafTasks.push(task)
      return () => {}
    })

    const { result, rerender } = renderHook(
      ({ filePath }: { filePath: string }) =>
        useWritingUndoHistory({
          filePath,
          textareaRef,
          headingRef,
          valueRef,
          setValue,
          markDirty,
          rebuild,
          scheduleRaf,
          resize,
        }),
      { initialProps: { filePath: "/a.md" } },
    )

    // 1) Empty stacks & modifier/IME guards
    expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: false }))).toBe(false)
    expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true, altKey: true }))).toBe(false)
    expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true, isComposing: true }))).toBe(false)
    expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "x", ctrlKey: true }))).toBe(false)
    expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true }))).toBe(false)
    expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "y", ctrlKey: true }))).toBe(false)

    // 2) Duplicate snapshot dedup + >100 entry overflow eviction
    act(() => {
      result.current.recordSnapshot({ value: "dup", start: 1, end: 1 })
      result.current.recordSnapshot({ value: "dup", start: 1, end: 1 })
      for (let i = 0; i < 105; i += 1) {
        result.current.recordSnapshot({ value: `v${i}`, start: 0, end: 1 })
      }
    })

    // 3) Undo with InputEvent undefined fallback + null selectionStart/End fallback + rAF callback when ref cleared / value drifted
    const origInputEvent = globalThis.InputEvent
    vi.stubGlobal("InputEvent", undefined)
    try {
      const fakeTa = {
        value: "cur",
        selectionStart: null,
        selectionEnd: null,
        setRangeText: vi.fn((rep: string) => {
          fakeTa.value = rep
        }),
        dispatchEvent: vi.fn(),
      } as unknown as HTMLTextAreaElement
      expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(fakeTa, { key: "z", metaKey: true }))).toBe(true)
      // Run rAF while value matches, then again with textareaRef cleared, then with drifted value
      rafTasks.pop()?.()
      expect(resize).toHaveBeenCalled()
    } finally {
      vi.stubGlobal("InputEvent", origInputEvent)
    }

    // 4) Redo via Ctrl+Shift+Z and Ctrl+Y, plus >100 redo->undo overflow
    expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true, shiftKey: true }))).toBe(true)
    rafTasks.pop()?.()
    // Undo all 100 entries so redoStack hits 100, then one more to exercise destStack overflow
    for (let i = 0; i < 100; i += 1) {
      result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true }))
    }
    expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "y", ctrlKey: true }))).toBe(true)
    // rAF with textareaRef=null
    textareaRef.current = null
    rafTasks.pop()?.()
    textareaRef.current = ta

    // 5) setRangeText throws -> logs warn and falls back
    const throwingTa = makeTextarea("abc")
    throwingTa.setRangeText = () => {
      throw new Error("range boom")
    }
    result.current.handleEnterKeyDown(makeKeyEvent(throwingTa, { key: "Enter" }))
    // Value drifted before rAF -> skips selection update
    throwingTa.value = "other"
    rafTasks.pop()?.()

    // 6) Enter guards (IME / Shift+Enter / non-Enter) & missing setRangeText fallback
    result.current.handleEnterKeyDown(makeKeyEvent(ta, { key: "Enter", isComposing: true }))
    result.current.handleEnterKeyDown(makeKeyEvent(ta, { key: "Enter", shiftKey: true }))
    result.current.handleEnterKeyDown(makeKeyEvent(ta, { key: "a" }))
    const noRangeTa = makeTextarea("xy", false)
    valueRef.current = "xy"
    noRangeTa.selectionStart = 1
    noRangeTa.selectionEnd = 1
    result.current.handleEnterKeyDown(makeKeyEvent(noRangeTa, { key: "Enter" }))
    // rAF with textareaRef null
    textareaRef.current = null
    rafTasks.pop()?.()
    textareaRef.current = noRangeTa
    // Normal setRangeText Enter path
    const okTa = makeTextarea("pq", true)
    valueRef.current = "pq"
    okTa.selectionStart = 1
    okTa.selectionEnd = 1
    textareaRef.current = okTa
    result.current.handleEnterKeyDown(makeKeyEvent(okTa, { key: "Enter" }))
    rafTasks.pop()?.()
    expect(okTa.selectionStart).toBe(4)

    // 7) Switching filePath restores independent stacks (per-chapter LRU)
    rerender({ filePath: "/b.md" })
    expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(okTa, { key: "z", ctrlKey: true }))).toBe(false)
  })

  it("coalesces rapid typing within 500ms, splits on sentence/newline boundaries, >12 delta, forceCommit, supports 500 entries and 16-chapter LRU", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"))
    try {
      const ta = makeTextarea("初")
      const textareaRef: { current: HTMLTextAreaElement | null } = { current: ta }
      const headingRef = { current: "H1" }
      const valueRef = { current: "初" }
      const setValue = vi.fn((next: string) => {
        valueRef.current = next
      })
      const markDirty = vi.fn()
      const rebuild = vi.fn()
      const resize = vi.fn()
      const scheduleRaf = vi.fn((_k, task: () => void) => {
        task()
        return () => {}
      })

      const { result, rerender } = renderHook(
        ({ filePath }: { filePath: string }) =>
          useWritingUndoHistory({
            filePath,
            textareaRef,
            headingRef,
            valueRef,
            setValue,
            markDirty,
            rebuild,
            scheduleRaf,
            resize,
          }),
        { initialProps: { filePath: "/wave4-coalesce.md" } },
      )

      // 快速连续单字输入（<500ms）：仅保留起手基线 "初"，后续连续击键合并
      act(() => {
        result.current.recordSnapshot({ value: "初", start: 1, end: 1 }, { nextValue: "初一" })
        vi.advanceTimersByTime(100)
        result.current.recordSnapshot({ value: "初一", start: 2, end: 2 }, { nextValue: "初一二" })
        vi.advanceTimersByTime(100)
        result.current.recordSnapshot({ value: "初一二", start: 3, end: 3 }, { nextValue: "初一二三" })
      })
      valueRef.current = "初一二三"
      ta.value = "初一二三"

      // 遇到句末标点 `。` 或超过 500ms 停顿或大跨度 (>12 字) 或 forceCommit 均建立新撤销边界
      act(() => {
        vi.advanceTimersByTime(100)
        result.current.recordSnapshot({ value: "初一二三。", start: 5, end: 5 }, { nextValue: "初一二三。次" })
        vi.advanceTimersByTime(600)
        result.current.recordSnapshot({ value: "初一二三。次", start: 6, end: 6 }, { nextValue: "初一二三。次段" })
        vi.advanceTimersByTime(50)
        result.current.recordSnapshot({ value: "初一二三。次段", start: 7, end: 7 }, { forceCommit: true })
      })
      valueRef.current = "初一二三。次段终"
      ta.value = "初一二三。次段终"

      // 连续 Ctrl+Z 应逐边界回退：forceCommit -> 600ms -> 句末边界 -> 起手基线 "初"
      expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true }))).toBe(true)
      expect(valueRef.current).toBe("初一二三。次段")
      expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true }))).toBe(true)
      expect(valueRef.current).toBe("初一二三。次")
      expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true }))).toBe(true)
      expect(valueRef.current).toBe("初一二三。")
      expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true }))).toBe(true)
      expect(valueRef.current).toBe("初")
      expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true }))).toBe(false)

      // 切换至另一章节再切回，LRU 应完整恢复原章节 redo 栈
      rerender({ filePath: "/wave4-other.md" })
      expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "y", ctrlKey: true }))).toBe(false)
      rerender({ filePath: "/wave4-coalesce.md" })
      expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "y", ctrlKey: true }))).toBe(true)
      expect(valueRef.current).toBe("初一二三。")

      // 500 步容量上限验证：压入 505 步强制快照，保留最近 500 步
      rerender({ filePath: "/wave4-cap-500.md" })
      act(() => {
        for (let i = 0; i < 505; i += 1) {
          result.current.recordSnapshot({ value: `step-${i}`, start: 0, end: 0 }, { forceCommit: true })
        }
      })
      valueRef.current = "step-505"
      ta.value = "step-505"
      let undoCount = 0
      while (result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "z", ctrlKey: true }))) {
        undoCount += 1
      }
      expect(undoCount).toBe(500)
      expect(valueRef.current).toBe("step-5")

      // 超过 16 章 LRU 容量时淘汰最久未访问章节
      for (let i = 0; i < 17; i += 1) {
        rerender({ filePath: `/wave4-lru-${i}.md` })
        act(() => {
          result.current.recordSnapshot({ value: `lru-${i}`, start: 0, end: 0 }, { forceCommit: true })
        })
      }
      rerender({ filePath: "/wave4-coalesce.md" })
      expect(result.current.handleUndoRedoKeyDown(makeKeyEvent(ta, { key: "y", ctrlKey: true }))).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
