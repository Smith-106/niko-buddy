// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { ChapterTreeFilterBar } from "./chapter-tree-filter-bar"
import type { ChapterFilterStatus } from "./chapter-tree-filter"

function ControlledHarness({
  initialKeyword = "",
  initialStatus = "all",
  onClearSpy,
}: {
  initialKeyword?: string
  initialStatus?: ChapterFilterStatus
  onClearSpy?: () => void
}) {
  const [keyword, setKeyword] = useState(initialKeyword)
  const [status, setStatus] = useState<ChapterFilterStatus>(initialStatus)
  return (
    <ChapterTreeFilterBar
      keyword={keyword}
      status={status}
      onKeywordChange={setKeyword}
      onStatusChange={setStatus}
      onClear={
        onClearSpy
          ? () => {
              onClearSpy()
              setKeyword("")
              setStatus("all")
            }
          : undefined
      }
      matchCount={2}
      totalCount={10}
    />
  )
}

describe("ChapterTreeFilterBar", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("updates keyword input, switches status chips, and clears active filters in one click", () => {
    const onClearSpy = vi.fn()
    render(<ControlledHarness onClearSpy={onClearSpy} />)

    const input = screen.getByTestId("chapter-tree-filter-input") as HTMLInputElement
    expect(input.value).toBe("")
    expect(screen.queryByTestId("chapter-tree-filter-clear")).toBeNull()
    expect(screen.getByTestId("chapter-tree-filter-chip-all").getAttribute("aria-pressed")).toBe("true")

    fireEvent.change(input, { target: { value: "夜雨" } })
    expect(input.value).toBe("夜雨")
    expect(screen.getByTestId("chapter-tree-filter-clear")).toBeTruthy()
    expect(screen.getByTestId("chapter-tree-filter-match-count")).toBeTruthy()

    const draftChip = screen.getByTestId("chapter-tree-filter-chip-draft")
    fireEvent.click(draftChip)
    expect(draftChip.getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByTestId("chapter-tree-filter-chip-all").getAttribute("aria-pressed")).toBe("false")

    const revisedChip = screen.getByTestId("chapter-tree-filter-chip-revised")
    fireEvent.click(revisedChip)
    expect(revisedChip.getAttribute("aria-pressed")).toBe("true")

    const finalChip = screen.getByTestId("chapter-tree-filter-chip-final")
    fireEvent.click(finalChip)
    expect(finalChip.getAttribute("aria-pressed")).toBe("true")

    fireEvent.click(screen.getByTestId("chapter-tree-filter-clear"))
    expect(onClearSpy).toHaveBeenCalledTimes(1)
    expect(input.value).toBe("")
    expect(screen.getByTestId("chapter-tree-filter-chip-all").getAttribute("aria-pressed")).toBe("true")
    expect(screen.queryByTestId("chapter-tree-filter-clear")).toBeNull()
  })

  it("resets keyword and status directly when onClear prop is omitted and handles Escape key", () => {
    const onKeywordChange = vi.fn()
    const onStatusChange = vi.fn()

    render(
      <ChapterTreeFilterBar
        keyword="dragon"
        status="final"
        onKeywordChange={onKeywordChange}
        onStatusChange={onStatusChange}
      />,
    )

    fireEvent.click(screen.getByTestId("chapter-tree-filter-clear"))
    expect(onKeywordChange).toHaveBeenCalledWith("")
    expect(onStatusChange).toHaveBeenCalledWith("all")

    onKeywordChange.mockClear()
    onStatusChange.mockClear()

    fireEvent.keyDown(screen.getByTestId("chapter-tree-filter-input"), { key: "Escape" })
    expect(onKeywordChange).toHaveBeenCalledWith("")
    expect(onStatusChange).toHaveBeenCalledWith("all")
  })
})
