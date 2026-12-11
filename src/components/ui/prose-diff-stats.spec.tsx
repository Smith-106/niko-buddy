// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * REV2-061 回归测试：ProseDiffStats 剪贴板拒权容错、重复点击定时器重置与卸载清理。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { logger } from "@/lib/utils"
import type { ProseDiffStatsData } from "./prose-diff-engine"
import { ProseDiffStats } from "./prose-diff-stats"

const BASE_STATS: ProseDiffStatsData = {
  addedChars: 12,
  deletedChars: 4,
  changedParagraphs: 2,
  totalHunks: 2,
  hasChanges: true,
}

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard")

function setMockClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  })
}

function restoreClipboard(): void {
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor)
  } else {
    Reflect.deleteProperty(navigator, "clipboard")
  }
}

describe("ProseDiffStats REV2-061 regressions", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
    restoreClipboard()
  })

  it("REV2-061: 剪贴板权限拒绝时安全捕获并记录告警，无未处理 rejection 且不误显已复制", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined)
    const writeText = vi.fn(() => Promise.reject(new Error("NotAllowedError: permission denied")))
    setMockClipboard(writeText)

    render(
      <ProseDiffStats
        stats={BASE_STATS}
        layout="split"
        activeHunkIndex={0}
        modifiedText="改写后的正文"
        onLayoutChange={vi.fn()}
        onStepHunk={vi.fn()}
      />,
    )

    const copyBtn = screen.getByTestId("prose-diff-copy")
    const initialLabel = copyBtn.textContent

    await act(async () => {
      fireEvent.click(copyBtn)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(writeText).toHaveBeenCalledWith("改写后的正文")
    expect(warnSpy).toHaveBeenCalledWith(
      "ProseDiffStats",
      "Failed to copy modified text to clipboard",
      expect.objectContaining({ error: expect.stringContaining("permission denied") }),
    )
    expect(copyBtn.textContent).toBe(initialLabel)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("REV2-061: 重复点击复制会清理旧定时器，仅在最后一次点击 1600ms 后恢复", async () => {
    const writeText = vi.fn(() => Promise.resolve())
    setMockClipboard(writeText)

    render(
      <ProseDiffStats
        stats={BASE_STATS}
        layout="unified"
        activeHunkIndex={0}
        modifiedText="重复复制测试"
        onLayoutChange={vi.fn()}
        onStepHunk={vi.fn()}
      />,
    )

    const copyBtn = screen.getByTestId("prose-diff-copy")
    const initialLabel = copyBtn.textContent

    await act(async () => {
      fireEvent.click(copyBtn)
      await Promise.resolve()
    })
    const copiedLabel = copyBtn.textContent
    expect(copiedLabel).not.toBe(initialLabel)
    expect(vi.getTimerCount()).toBe(1)

    // 1000ms 后再次点击：必须清掉第一次的 1600ms 定时器并重新计时
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    await act(async () => {
      fireEvent.click(copyBtn)
      await Promise.resolve()
    })
    expect(vi.getTimerCount()).toBe(1)

    // 再过 700ms（距第一次已 1700ms，距第二次仅 700ms）：仍应保持已复制态
    act(() => {
      vi.advanceTimersByTime(700)
    })
    expect(copyBtn.textContent).toBe(copiedLabel)

    // 再过 900ms（距第二次满 1600ms）：恢复初始态且无残留定时器
    act(() => {
      vi.advanceTimersByTime(900)
    })
    expect(copyBtn.textContent).toBe(initialLabel)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("REV2-061: 组件卸载时清理未到期定时器，且卸载后迟到的 clipboard resolve 不再调度定时器", async () => {
    let resolvePendingCopy: (() => void) | null = null
    const writeText = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePendingCopy = resolve
          }),
      )
    setMockClipboard(writeText)

    // 1) 复制成功挂起 1600ms 定时器后立即卸载 -> 定时器必须被 clearTimeout 清理
    const first = render(
      <ProseDiffStats
        stats={BASE_STATS}
        layout="split"
        activeHunkIndex={0}
        modifiedText="卸载清理测试"
        onLayoutChange={vi.fn()}
        onStepHunk={vi.fn()}
      />,
    )

    await act(async () => {
      fireEvent.click(screen.getByTestId("prose-diff-copy"))
      await Promise.resolve()
    })
    expect(vi.getTimerCount()).toBe(1)

    first.unmount()
    expect(vi.getTimerCount()).toBe(0)

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(vi.getTimerCount()).toBe(0)

    // 2) 复制 Promise 尚未 resolve 时组件已卸载 -> 迟到 resolve 不得设置状态或创建新定时器
    const second = render(
      <ProseDiffStats
        stats={BASE_STATS}
        layout="split"
        activeHunkIndex={0}
        modifiedText="迟到完成测试"
        onLayoutChange={vi.fn()}
        onStepHunk={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId("prose-diff-copy"))
    second.unmount()

    await act(async () => {
      resolvePendingCopy?.()
      await Promise.resolve()
    })
    expect(vi.getTimerCount()).toBe(0)
  })
})
