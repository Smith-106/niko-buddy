// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { FileNode } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  computeSpy: vi.fn(),
  wikiState: {
    project: { id: "p1", name: "测试书", path: "/books/wiki-test" },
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
    computeWikilinkPopoverPosition: (textarea: HTMLTextAreaElement, offset: number) => {
      mocks.computeSpy(textarea, offset)
      return actual.computeWikilinkPopoverPosition(textarea, offset)
    },
  }
})

import { computeWikilinkPopoverPosition } from "./wikilink-autocomplete"
import { useWritingWikilinkAutocomplete } from "./use-writing-wikilink-autocomplete"

setupDomGlobals()

describe("REV-040：wikilink 坐标测量持久镜像复用与输入锚点缓存", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ""
  })

  afterEach(() => {
    cleanup()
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

  it("useWritingWikilinkAutocomplete 在输入 [[query 字符期间零重复重排，仅在打开/start变更/滚动/resize 时重算位置", () => {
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

    // 3. textarea 滚动触发重算
    act(() => {
      el.scrollTop = 48
      fireEvent.scroll(el)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(2)

    // 4. 窗口 resize 触发重算
    act(() => {
      fireEvent(window, new Event("resize"))
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(3)

    // 5. detected.start 位置变化触发重算
    act(() => {
      el.value = "前文 [[林"
      el.selectionStart = el.value.length
      latestHook.syncFromTextarea(el.value, el)
    })
    expect(mocks.computeSpy).toHaveBeenCalledTimes(4)

    // 6. 关闭后再在同一 start 重新打开触发重算
    act(() => {
      latestHook.dismiss()
    })
    expect(latestHook.isOpen).toBe(false)
    act(() => {
      latestHook.syncFromTextarea(el.value, el)
    })
    expect(latestHook.isOpen).toBe(true)
    expect(mocks.computeSpy).toHaveBeenCalledTimes(5)
  })
})
