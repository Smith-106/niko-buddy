// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { computeProseDiff } from "./prose-diff-engine"
import { ProseDiffViewer } from "./prose-diff-viewer"

afterEach(() => cleanup())

describe("computeProseDiff & ProseDiffViewer", () => {
  it("aligns CJK paragraphs and highlights intra-paragraph Myers changes", () => {
    const orig = "沈砚推开木门。\n巷口落雨。\n老狗趴在檐下。"
    const mod = "沈砚猛地推开木门。\n巷口落雨。\n老狗抬起头望向雾中。"
    const result = computeProseDiff(orig, mod)

    expect(result.stats.hasChanges).toBe(true)
    expect(result.stats.changedParagraphs).toBe(2)
    expect(result.stats.totalHunks).toBe(2)
    expect(result.stats.addedChars).toBeGreaterThan(0)

    const { container } = render(
      <ProseDiffViewer original={orig} modified={mod} defaultLayout="unified" />,
    )
    expect(container.querySelectorAll("ins").length).toBeGreaterThan(0)
    expect(container.querySelectorAll("del").length).toBeGreaterThan(0)
    expect(screen.getByTestId("prose-diff-stats")).toBeTruthy()
  })

  it("collapses long unchanged context runs and expands on click", () => {
    const unchanged = Array.from({ length: 8 }, (_, idx) => `未改段落 ${idx + 1}`).join("\n")
    const orig = `首段原文\n${unchanged}\n末段原文`
    const mod = `首段改写\n${unchanged}\n末段改写`

    render(<ProseDiffViewer original={orig} modified={mod} defaultLayout="unified" />)
    const expandBtn = screen.getByRole("button", { name: /未改段落|unchanged/i })
    expect(expandBtn).toBeTruthy()
    fireEvent.click(expandBtn)
    expect(screen.getByText("未改段落 4")).toBeTruthy()
  })

  it("switches Split/Unified layouts, handles empty diff, and navigates hunks via [ / ]", () => {
    const { rerender } = render(
      <ProseDiffViewer
        original="一段旧文\n不变段\n二段旧文"
        modified="一段新文\n不变段\n二段新文"
        defaultLayout="split"
      />,
    )
    expect(screen.getByTestId("prose-diff-layout-split").getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(screen.getByTestId("prose-diff-layout-unified"))
    expect(screen.getByTestId("prose-diff-layout-unified").getAttribute("aria-pressed")).toBe("true")

    const viewer = screen.getByTestId("prose-diff-viewer")
    fireEvent.keyDown(viewer, { key: "]" })
    fireEvent.keyDown(viewer, { key: "[" })

    rerender(<ProseDiffViewer original="一致正文" modified="一致正文" />)
    expect(screen.getByTestId("prose-diff-empty")).toBeTruthy()
  })
})
