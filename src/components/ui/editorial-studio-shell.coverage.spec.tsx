// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Paper Ink Studio 编辑台共享原语（editorial-studio-shell.tsx）全分支覆盖单测。
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import {
  EditorialCategoryNav,
  EditorialOverviewGrid,
  EditorialRailCard,
  EditorialStudioShell,
  type EditorialCategoryNavItem,
  type EditorialOverviewTile,
} from "./editorial-studio-shell"

describe("EditorialStudioShell", () => {
  afterEach(cleanup)

  it("renders all 4 rail layout combinations (both rails, left only, right only, main only) with optional header", () => {
    const both = render(
      <EditorialStudioShell
        testId="shell-both"
        className="custom-shell"
        header={<div data-testid="shell-header">顶部栏</div>}
        leftRail={<div data-testid="shell-left">左栏</div>}
        rightRail={<div data-testid="shell-right">右栏</div>}
        main={<div data-testid="shell-main">主区</div>}
        mainAriaLabel="主编辑区"
      />,
    )
    expect(screen.getByTestId("shell-both").className).toContain("custom-shell")
    expect(screen.getByTestId("shell-header")).toBeTruthy()
    expect(screen.getByTestId("shell-left")).toBeTruthy()
    expect(screen.getByTestId("shell-right")).toBeTruthy()
    expect(screen.getByRole("region", { name: "主编辑区" })).toBeTruthy()
    both.unmount()

    const leftOnly = render(
      <EditorialStudioShell
        testId="shell-left-only"
        leftRail={<div>左栏</div>}
        main={<div>主区</div>}
      />,
    )
    expect(screen.getByTestId("shell-left-only").querySelector("header")).toBeNull()
    expect(screen.getByTestId("shell-left-only").querySelectorAll("aside")).toHaveLength(1)
    leftOnly.unmount()

    const rightOnly = render(
      <EditorialStudioShell
        testId="shell-right-only"
        rightRail={<div>右栏</div>}
        main={<div>主区</div>}
      />,
    )
    expect(screen.getByTestId("shell-right-only").querySelectorAll("aside")).toHaveLength(1)
    rightOnly.unmount()

    const mainOnly = render(
      <EditorialStudioShell testId="shell-main-only" main={<div>仅主区</div>} />,
    )
    expect(screen.getByTestId("shell-main-only").querySelectorAll("aside")).toHaveLength(0)
    mainOnly.unmount()
  })
})

describe("EditorialCategoryNav", () => {
  afterEach(cleanup)

  const navItems: EditorialCategoryNavItem[] = [
    { id: "overview", label: "总览", count: 12, testId: "cat-overview" },
    { id: "chapters", label: "章节", count: "20+", testId: "cat-chapters" },
    { id: "notes", label: "设定集", testId: "cat-notes" },
  ]

  it("handles click selection, active aria-current, roving tabIndex, and full keyboard navigation", () => {
    const onSelect = vi.fn()
    const { rerender } = render(
      <EditorialCategoryNav
        title="分类目录"
        items={navItems}
        activeId="overview"
        onSelect={onSelect}
        className="nav-extra"
      />,
    )

    const nav = screen.getByRole("navigation", { name: "分类目录" })
    expect(nav.className).toContain("nav-extra")

    const btn0 = screen.getByTestId("cat-overview")
    const btn1 = screen.getByTestId("cat-chapters")
    const btn2 = screen.getByTestId("cat-notes")

    expect(btn0.getAttribute("aria-current")).toBe("page")
    expect(btn0.tabIndex).toBe(0)
    expect(btn1.getAttribute("aria-current")).toBeNull()
    expect(btn1.tabIndex).toBe(-1)
    expect(btn0.textContent).toContain("12")
    expect(btn1.textContent).toContain("20+")

    // 点击切换
    fireEvent.click(btn1)
    expect(onSelect).toHaveBeenCalledWith("chapters")

    // ArrowDown / ArrowRight 循环前进
    fireEvent.keyDown(btn0, { key: "ArrowDown" })
    expect(onSelect).toHaveBeenLastCalledWith("chapters")
    expect(document.activeElement).toBe(btn1)

    fireEvent.keyDown(btn2, { key: "ArrowRight" })
    expect(onSelect).toHaveBeenLastCalledWith("overview")
    expect(document.activeElement).toBe(btn0)

    // ArrowUp / ArrowLeft 循环后退
    fireEvent.keyDown(btn0, { key: "ArrowUp" })
    expect(onSelect).toHaveBeenLastCalledWith("notes")
    expect(document.activeElement).toBe(btn2)

    fireEvent.keyDown(btn1, { key: "ArrowLeft" })
    expect(onSelect).toHaveBeenLastCalledWith("overview")
    expect(document.activeElement).toBe(btn0)

    // End 与 Home
    fireEvent.keyDown(btn0, { key: "End" })
    expect(onSelect).toHaveBeenLastCalledWith("notes")
    expect(document.activeElement).toBe(btn2)

    fireEvent.keyDown(btn2, { key: "Home" })
    expect(onSelect).toHaveBeenLastCalledWith("overview")
    expect(document.activeElement).toBe(btn0)

    // 未拦截键不触发 onSelect
    const countBefore = onSelect.mock.calls.length
    fireEvent.keyDown(btn0, { key: "Tab" })
    fireEvent.keyDown(btn0, { key: "a" })
    expect(onSelect).toHaveBeenCalledTimes(countBefore)

    // activeId 未匹配任何项时首项回退 tabIndex=0
    rerender(
      <EditorialCategoryNav
        title="分类目录"
        items={navItems}
        activeId="missing-id"
        onSelect={onSelect}
      />,
    )
    expect(screen.getByTestId("cat-overview").tabIndex).toBe(0)
    expect(screen.getByTestId("cat-chapters").tabIndex).toBe(-1)
    expect(screen.getByTestId("cat-overview").getAttribute("aria-current")).toBeNull()

    // 空列表安全渲染
    rerender(
      <EditorialCategoryNav title="空目录" items={[]} activeId="" onSelect={onSelect} />,
    )
    expect(screen.getByRole("navigation", { name: "空目录" }).querySelectorAll("button")).toHaveLength(0)
  })
})

describe("EditorialOverviewGrid", () => {
  afterEach(cleanup)

  function makeTiles(count: number, onClick: (id: string) => void): EditorialOverviewTile[] {
    return Array.from({ length: count }, (_, idx) => ({
      id: `tile-${idx}`,
      title: `门户 ${idx + 1}`,
      description: `说明文本 ${idx + 1}`,
      icon: <span>I{idx}</span>,
      meta: idx % 2 === 0 ? `${idx + 1} 项` : undefined,
      testId: `overview-tile-${idx}`,
      onClick: () => onClick(`tile-${idx}`),
    }))
  }

  it("renders subtitle, clicks tiles, and covers 2-col and 3-col last-row border branches", () => {
    const onTileClick = vi.fn()

    // 偶数 < 7（4 项：2 列模式）
    const g4 = render(
      <EditorialOverviewGrid
        heading="工作台门户"
        subtitle="选择一项进入编辑"
        tiles={makeTiles(4, onTileClick)}
        className="grid-custom"
      />,
    )
    expect(screen.getByText("工作台门户")).toBeTruthy()
    expect(screen.getByText("选择一项进入编辑")).toBeTruthy()
    fireEvent.click(screen.getByTestId("overview-tile-0"))
    expect(onTileClick).toHaveBeenCalledWith("tile-0")
    expect(screen.getByTestId("overview-tile-2").className).toContain("@[34rem]/main:border-b-0")
    g4.unmount()

    // 奇数 < 7（3 项，无 subtitle）
    const g3 = render(<EditorialOverviewGrid heading="三项门户" tiles={makeTiles(3, onTileClick)} />)
    expect(screen.getByTestId("overview-tile-2").className).toContain("@[34rem]/main:border-b-0")
    g3.unmount()

    // 9 项（>= 7 且整除 3：lastThreeColRem === 0）
    const g9 = render(<EditorialOverviewGrid heading="九宫门户" tiles={makeTiles(9, onTileClick)} />)
    expect(screen.getByTestId("overview-tile-6").className).toContain("@[68rem]/main:border-b-0")
    g9.unmount()

    // 10 项（>= 7 且余 1：idx=8 命中 isLastTwoColRow && !isLastThreeColRow）
    const g10 = render(<EditorialOverviewGrid heading="十项门户" tiles={makeTiles(10, onTileClick)} />)
    expect(screen.getByTestId("overview-tile-8").className).toContain("@[68rem]/main:border-b")
    expect(screen.getByTestId("overview-tile-9").className).toContain("@[68rem]/main:border-b-0")
    g10.unmount()
  })
})

describe("EditorialRailCard", () => {
  afterEach(cleanup)

  it("renders with full optional props and minimal props", () => {
    const full = render(
      <EditorialRailCard
        testId="rail-full"
        title="健康状态"
        icon={<span data-testid="rail-icon">★</span>}
        description="全部检查已通过"
        className="rail-extra"
      >
        <div data-testid="rail-child">子内容</div>
      </EditorialRailCard>,
    )
    expect(screen.getByTestId("rail-full").className).toContain("rail-extra")
    expect(screen.getByTestId("rail-icon")).toBeTruthy()
    expect(screen.getByText("全部检查已通过")).toBeTruthy()
    expect(screen.getByTestId("rail-child")).toBeTruthy()
    full.unmount()

    const minimal = render(<EditorialRailCard testId="rail-min" title="最小卡片" />)
    expect(screen.getByTestId("rail-min").querySelector("p")).toBeNull()
    expect(screen.getByText("最小卡片")).toBeTruthy()
    minimal.unmount()
  })
})
