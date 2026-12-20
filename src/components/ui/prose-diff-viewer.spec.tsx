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

  it("REV2-053: resets expandedBlockIds and activeHunkIndex when original or modified changes", () => {
    const unchangedA = Array.from({ length: 8 }, (_, idx) => `甲章未改段 ${idx + 1}`).join("\n")
    const origA = `甲章首段旧\n${unchangedA}\n甲章末段旧`
    const modA = `甲章首段新\n${unchangedA}\n甲章末段新`

    const unchangedB = Array.from({ length: 8 }, (_, idx) => `乙章未改段 ${idx + 1}`).join("\n")
    const origB = `乙章首段旧\n${unchangedB}\n乙章末段旧`
    const modB = `乙章首段新\n${unchangedB}\n乙章末段新`

    const { rerender, container } = render(
      <ProseDiffViewer original={origA} modified={modA} defaultLayout="split" />,
    )

    // 切换用户布局为 unified，验证切章后布局偏好保持不变
    fireEvent.click(screen.getByTestId("prose-diff-layout-unified"))
    expect(screen.getByTestId("prose-diff-layout-unified").getAttribute("aria-pressed")).toBe("true")

    // 展开甲章折叠块（collapsed-3-7），并将 activeHunkIndex 移至第 2/2 处改动
    const expandBtnA = screen.getByTestId("prose-diff-expand-collapsed-3-7")
    fireEvent.click(expandBtnA)
    expect(screen.getByText("甲章未改段 4")).toBeTruthy()

    fireEvent.click(screen.getByTestId("prose-diff-next-hunk"))
    expect(screen.getByTestId("prose-diff-stats").textContent).toMatch(/2\s*\/\s*2/)
    expect(container.querySelector('[data-hunk-row="row-9"]')?.className).toContain("ring-1")

    // 仅变更非 diff 属性（className）时，展开状态与当前改动定位均保留
    rerender(
      <ProseDiffViewer
        original={origA}
        modified={modA}
        defaultLayout="split"
        className="custom-wrapper"
      />,
    )
    expect(screen.getByText("甲章未改段 4")).toBeTruthy()
    expect(screen.getByTestId("prose-diff-stats").textContent).toMatch(/2\s*\/\s*2/)

    // 切换至乙章（拥有相同折叠块 id collapsed-3-7）：必须重置展开块集合与 activeHunkIndex
    rerender(<ProseDiffViewer original={origB} modified={modB} defaultLayout="split" />)
    expect(screen.getByTestId("prose-diff-expand-collapsed-3-7")).toBeTruthy()
    expect(screen.queryByText("乙章未改段 4")).toBeNull()
    expect(screen.getByTestId("prose-diff-stats").textContent).toMatch(/1\s*\/\s*2/)
    expect(container.querySelector('[data-hunk-row="row-0"]')?.className).toContain("ring-1")
    // 用户的 layout 偏好（unified）在切换正文时保持不变
    expect(screen.getByTestId("prose-diff-layout-unified").getAttribute("aria-pressed")).toBe("true")

    // 再次切回甲章（A -> B -> A）：不应复活旧展开块或旧 hunk 索引
    rerender(<ProseDiffViewer original={origA} modified={modA} defaultLayout="split" />)
    expect(screen.getByTestId("prose-diff-expand-collapsed-3-7")).toBeTruthy()
    expect(screen.queryByText("甲章未改段 4")).toBeNull()
    expect(screen.getByTestId("prose-diff-stats").textContent).toMatch(/1\s*\/\s*2/)
    expect(container.querySelector('[data-hunk-row="row-0"]')?.className).toContain("ring-1")
  })

  it("covers pure inserts, pure deletes, multi-row hunks, empty-line modify, and large-paragraph fallback", () => {
    const pureInsert = computeProseDiff("首段\n末段", "首段\n新增一\n新增二\n末段")
    expect(pureInsert.rows.filter((r) => r.type === "insert")).toHaveLength(2)
    expect(pureInsert.stats.addedChars).toBeGreaterThan(0)
    expect(pureInsert.stats.totalHunks).toBe(1)

    const pureDelete = computeProseDiff("首段\n删去一\n删去二\n末段", "首段\n末段")
    expect(pureDelete.rows.filter((r) => r.type === "delete")).toHaveLength(2)
    expect(pureDelete.stats.deletedChars).toBeGreaterThan(0)
    expect(pureDelete.stats.totalHunks).toBe(1)

    const emptyToText = computeProseDiff("\n锚点行", "补写首行\n锚点行")
    expect(emptyToText.rows.some((r) => r.type === "modify")).toBe(true)

    const hugeOrig = "甲".repeat(900)
    const hugeMod = "乙".repeat(900)
    const hugeDiff = computeProseDiff(hugeOrig, hugeMod)
    expect(hugeDiff.rows[0]?.inlineSegments).toEqual([
      { type: "delete", text: hugeOrig },
      { type: "insert", text: hugeMod },
    ])
  })
})
