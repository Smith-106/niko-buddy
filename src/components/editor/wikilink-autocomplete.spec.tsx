// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { FileNode } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  computeSpy: vi.fn(),
  wikiState: {
    project: { id: "p1", name: "测试书", path: "/books/wiki-test" } as { id: string; name: string; path: string } | null,
    selectedFile: "/books/wiki-test/wiki/chapters/001.md" as string | null,
    fileTree: [
      {
        name: "wiki",
        path: "/books/wiki-test/wiki",
        is_dir: true,
        children: [
          {
            name: "entities",
            path: "/books/wiki-test/wiki/entities",
            is_dir: true,
            children: [
              { name: "林青玄.md", path: "/books/wiki-test/wiki/entities/林青玄.md", is_dir: false },
              { name: "林寒霜.md", path: "/books/wiki-test/wiki/entities/林寒霜.md", is_dir: false },
            ],
          },
        ],
      },
    ] as FileNode[],
    setSelectedFile: vi.fn(),
    setActiveView: vi.fn(),
  },
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: typeof mocks.wikiState) => unknown) => selector(mocks.wikiState),
}))

vi.mock("./wikilink-autocomplete", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./wikilink-autocomplete")>()
  return {
    ...actual,
    computeWikilinkPopoverPosition: (
      textarea: HTMLTextAreaElement,
      offset: number,
      popoverHeight?: number,
    ) => {
      mocks.computeSpy(textarea, offset)
      return actual.computeWikilinkPopoverPosition(textarea, offset, popoverHeight)
    },
  }
})

import { clearWikilinkMeasureCache, computeWikilinkPopoverPosition } from "./wikilink-autocomplete"
import { useWritingWikilinkAutocomplete } from "./use-writing-wikilink-autocomplete"

setupDomGlobals()

describe("REV-040 / REV2-039 / REV2-055 / REV2-056：wikilink 坐标测量、节流、切页重置与视口钳制", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearWikilinkMeasureCache()
    mocks.wikiState.project = { id: "p1", name: "测试书", path: "/books/wiki-test" }
    mocks.wikiState.selectedFile = "/books/wiki-test/wiki/chapters/001.md"
    document.body.innerHTML = ""
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("computeWikilinkPopoverPosition 复用单一持久离屏 mirror 且仅在目标 textarea/宽度/字体变化时重写样式", () => {
    const ta1 = document.createElement("textarea")
    ta1.value = "前文 [[林青玄"
    ta1.style.fontSize = "16px"
    ta1.style.width = "480px"
    document.body.appendChild(ta1)

    const createSpy = vi.spyOn(document, "createElement")
    const appendSpy = vi.spyOn(document.body, "appendChild")
    const removeSpy = vi.spyOn(Element.prototype, "remove")

    computeWikilinkPopoverPosition(ta1, 3)
    const mirrors = document.querySelectorAll('[data-qmai-wikilink-measure-mirror="true"]')
    expect(mirrors).toHaveLength(1)
    const mirror = mirrors[0] as HTMLDivElement
    expect(mirror.textContent).toBe("")
    expect(mirror.style.fontSize).toBe("16px")
    expect(removeSpy).not.toHaveBeenCalled()

    const initialCreateCount = createSpy.mock.calls.length
    const initialAppendCount = appendSpy.mock.calls.length

    // 同 textarea 且宽度/字体未变：零 createElement、零 appendChild、零 remove、零重复写样式
    const setStylePropSpy = vi.spyOn(mirror.style, "fontSize", "set")
    computeWikilinkPopoverPosition(ta1, 3)
    computeWikilinkPopoverPosition(ta1, 5)
    expect(createSpy).toHaveBeenCalledTimes(initialCreateCount)
    expect(appendSpy).toHaveBeenCalledTimes(initialAppendCount)
    expect(removeSpy).not.toHaveBeenCalled()
    expect(setStylePropSpy).not.toHaveBeenCalled()
    expect(document.querySelectorAll('[data-qmai-wikilink-measure-mirror="true"]')).toHaveLength(1)
    expect(mirror.textContent).toBe("")

    // 字体变化时按需重新同步样式，仍复用同一个 mirror
    ta1.style.fontSize = "20px"
    computeWikilinkPopoverPosition(ta1, 3)
    expect(mirror.style.fontSize).toBe("20px")
    expect(document.querySelectorAll('[data-qmai-wikilink-measure-mirror="true"]')).toHaveLength(1)

    // 切换到另一 textarea 时重新同步样式，仍复用同一个 mirror
    const ta2 = document.createElement("textarea")
    ta2.value = "[[测试"
    ta2.style.fontSize = "14px"
    document.body.appendChild(ta2)
    computeWikilinkPopoverPosition(ta2, 0)
    expect(mirror.style.fontSize).toBe("14px")
    expect(document.querySelectorAll('[data-qmai-wikilink-measure-mirror="true"]')).toHaveLength(1)
  })

  it("useWritingWikilinkAutocomplete 在输入 [[query 字符期间零重复重排，仅在打开/start变更/滚动/resize 时按 rAF 节流重算位置", () => {
    vi.useFakeTimers()
    let latestHook!: ReturnType<typeof useWritingWikilinkAutocomplete>
    let textareaEl: HTMLTextAreaElement | null = null

    function Harness() {
      const textareaRef = useRef<HTMLTextAreaElement | null>(null)
      latestHook = useWritingWikilinkAutocomplete({
        value: "",
        heading: "",
        textareaRef,
        setValue: vi.fn(),
        markDirty: vi.fn(),
        rebuild: vi.fn(),
        scheduleRaf: vi.fn(),
        resize: vi.fn(),
      })
      return (
        <textarea
          ref={(node) => {
            textareaRef.current = node
            textareaEl = node
          }}
        />
      )
    }

    render(<Harness />)
    expect(textareaEl).not.toBeNull()
    const el = textareaEl!

    // 1. 首次触发 [[ 打开弹窗：计算 1 次
    act(() => {
      el.value = "[["
      el.selectionStart = 2
      latestHook.syncFromTextarea(el.value, el)
    })
    expect(latestHook.isOpen).toBe(true)
    expect(mocks.computeSpy).toHaveBeenCalledTimes(1)

    // 2. 连续键入查询字符（detected.start 与 scroll 均不变）：0 次额外坐标重算
    for (const nextText of ["[[林", "[[林青", "[[林青玄"]) {
      act(() => {
        el.value = nextText
        el.selectionStart = nextText.length
        latestHook.syncFromTextarea(nextText, el)
      })
    }
    expect(latestHook.query).toBe("林青玄")
    expect(latestHook.candidates).toHaveLength(1)
    expect(mocks.computeSpy).toHaveBeenCalledTimes(1)

    // 3. REV2-039: 同帧内高频连续滚动/resize 合并为单次 rAF 重算
    act(() => {
      for (let i = 1; i <= 10; i += 1) {
        el.scrollTop = i * 8
        fireEvent.scroll(el)
      }
      fireEvent(window, new Event("resize"))
    })
    // 尚未到下一动画帧前不触发同步重排
    expect(mocks.computeSpy).toHaveBeenCalledTimes(1)
    act(() => {
      vi.advanceTimersByTime(16)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(2)

    // 4. 窗口 resize 在下一帧触发重算
    act(() => {
      fireEvent(window, new Event("resize"))
      vi.advanceTimersByTime(16)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(3)

    // 5. detected.start 位置变化触发重算
    act(() => {
      el.value = "前文 [[林"
      el.selectionStart = el.value.length
      latestHook.syncFromTextarea(el.value, el)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(4)

    // 6. 关闭时取消尚未触发的 rAF，不会在关闭后再重算
    act(() => {
      el.scrollTop = 120
      fireEvent.scroll(el)
      latestHook.dismiss()
      vi.advanceTimersByTime(32)
    })
    expect(latestHook.isOpen).toBe(false)
    expect(mocks.computeSpy).toHaveBeenCalledTimes(4)

    // 7. 关闭后再在同一 start 重新打开触发重算
    act(() => {
      latestHook.syncFromTextarea(el.value, el)
    })
    expect(latestHook.isOpen).toBe(true)
    expect(mocks.computeSpy).toHaveBeenCalledTimes(5)
  })

  it("REV2-039: 文本与偏移未变时滚动重算复用镜像偏移缓存，避免重复回流测量 mirror", () => {
    const ta = document.createElement("textarea")
    ta.value = "这是一段很长的章节正文 [[林青玄"
    ta.style.fontSize = "16px"
    ta.style.width = "480px"
    document.body.appendChild(ta)

    computeWikilinkPopoverPosition(ta, 12)
    const mirror = document.querySelector('[data-qmai-wikilink-measure-mirror="true"]') as HTMLDivElement
    expect(mirror).not.toBeNull()

    const mirrorRectSpy = vi.spyOn(mirror, "getBoundingClientRect")
    ta.scrollTop = 40
    computeWikilinkPopoverPosition(ta, 12)
    ta.scrollTop = 80
    computeWikilinkPopoverPosition(ta, 12)
    expect(mirrorRectSpy).not.toHaveBeenCalled()
  })

  it("REV2-055: 切换 filePath 或 project.path 时立即重置弹窗状态，按 Enter 不会用旧偏移切片新文件", () => {
    const setValueSpy = vi.fn()
    let latestHook!: ReturnType<typeof useWritingWikilinkAutocomplete>
    let textareaEl: HTMLTextAreaElement | null = null

    function Harness({ value, filePath }: { value: string; filePath: string }) {
      const textareaRef = useRef<HTMLTextAreaElement | null>(null)
      latestHook = useWritingWikilinkAutocomplete({
        value,
        heading: "",
        filePath,
        textareaRef,
        setValue: setValueSpy,
        markDirty: vi.fn(),
        rebuild: vi.fn(),
        scheduleRaf: vi.fn(),
        resize: vi.fn(),
      })
      return (
        <textarea
          ref={(node) => {
            textareaRef.current = node
            textareaEl = node
          }}
          value={value}
          onChange={() => {}}
        />
      )
    }

    const { rerender } = render(
      <Harness value="前文 [[林" filePath="/books/wiki-test/wiki/chapters/001.md" />,
    )
    const el = textareaEl!

    act(() => {
      el.selectionStart = el.value.length
      latestHook.syncFromTextarea(el.value, el)
    })
    expect(latestHook.isOpen).toBe(true)
    expect(latestHook.query).toBe("林")

    // 切换到新文件后，状态立即归零，Enter 不得命中旧 trigger 切片新文本
    rerender(<Harness value="第二章全新正文内容" filePath="/books/wiki-test/wiki/chapters/002.md" />)
    expect(latestHook.isOpen).toBe(false)
    expect(latestHook.query).toBe("")
    expect(latestHook.position).toBeNull()
    expect(latestHook.candidates).toEqual([])

    const enterEvent = {
      key: "Enter",
      preventDefault: vi.fn(),
      nativeEvent: { isComposing: false },
    } as unknown as ReactKeyboardEvent<HTMLTextAreaElement>
    expect(latestHook.handleKeyDown(enterEvent)).toBe(false)
    expect(setValueSpy).not.toHaveBeenCalled()

    // 重新打开后切换 project.path 也同样重置
    rerender(<Harness value="第二章 [[林" filePath="/books/wiki-test/wiki/chapters/002.md" />)
    act(() => {
      el.selectionStart = el.value.length
      latestHook.syncFromTextarea(el.value, el)
    })
    expect(latestHook.isOpen).toBe(true)

    mocks.wikiState.project = { id: "p2", name: "另一本书", path: "/books/other-book" }
    rerender(<Harness value="另一本书正文" filePath="/books/wiki-test/wiki/chapters/002.md" />)
    expect(latestHook.isOpen).toBe(false)
    expect(latestHook.query).toBe("")
    expect(latestHook.handleKeyDown(enterEvent)).toBe(false)
    expect(setValueSpy).not.toHaveBeenCalled()
  })

  it("REV2-056: 短视口下 placement=above 计入浮层高度钳制或翻转至 below，永不裁切出视口顶部", () => {
    const originalInnerHeight = window.innerHeight
    const originalInnerWidth = window.innerWidth
    const ta = document.createElement("textarea")
    ta.value = "前文 [[林"
    ta.style.fontSize = "16px"
    ta.style.lineHeight = "26px"
    ta.style.width = "480px"
    document.body.appendChild(ta)

    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 })
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 400 })

      // 情形 1：光标位于 y=220（上方空间 202 > 下方空间 136，但均小于 264）-> placement=above，top 须 >= 12 + 264 = 276
      vi.spyOn(ta, "getBoundingClientRect").mockReturnValue({
        left: 40,
        top: 220,
        right: 520,
        bottom: 360,
        width: 480,
        height: 140,
        x: 40,
        y: 220,
        toJSON: () => ({}),
      } as DOMRect)
      const posAbove = computeWikilinkPopoverPosition(ta, 3, 264)
      expect(posAbove.placement).toBe("above")
      expect(posAbove.top - 264).toBeGreaterThanOrEqual(12)
      expect(posAbove.top).toBeLessThanOrEqual(400 - 12)

      // 情形 2：光标位于 y=160（下方空间 196 > 上方空间 142，均小于 264）-> 翻转至 below，且上下不越界
      vi.spyOn(ta, "getBoundingClientRect").mockReturnValue({
        left: 40,
        top: 160,
        right: 520,
        bottom: 300,
        width: 480,
        height: 140,
        x: 40,
        y: 160,
        toJSON: () => ({}),
      } as DOMRect)
      const posFlipBelow = computeWikilinkPopoverPosition(ta, 3, 264)
      expect(posFlipBelow.placement).toBe("below")
      expect(posFlipBelow.top).toBeGreaterThanOrEqual(12)
      expect(posFlipBelow.top + 264).toBeLessThanOrEqual(400 - 12)

      // 情形 3：极矮视口（innerHeight=220 < 264 + 24）-> 按视口可用高度钳制，顶部仍 >= 12
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 220 })
      const posTiny = computeWikilinkPopoverPosition(ta, 3, 264)
      const effectiveHeight = 220 - 24
      if (posTiny.placement === "above") {
        expect(posTiny.top - effectiveHeight).toBeGreaterThanOrEqual(12)
        expect(posTiny.top).toBeLessThanOrEqual(220 - 12)
      } else {
        expect(posTiny.top).toBeGreaterThanOrEqual(12)
        expect(posTiny.top + effectiveHeight).toBeLessThanOrEqual(220 - 12)
      }
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight })
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalInnerWidth })
    }
  })
})
