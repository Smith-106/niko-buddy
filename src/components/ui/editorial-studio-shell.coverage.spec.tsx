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
  EditorialStudioBody,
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

  it("applies stretchMain=true by default and omits flex/self-stretch when stretchMain=false", () => {
    const stretched = render(
      <EditorialStudioShell main={<div>主区</div>} mainAriaLabel="可伸展主区" />,
    )
    const defaultRegion = screen.getByRole("region", { name: "可伸展主区" })
    expect(defaultRegion.className).toContain("@container/main")
    expect(defaultRegion.className).toContain("flex")
    expect(defaultRegion.className).toContain("flex-col")
    expect(defaultRegion.className).toContain("self-stretch")
    stretched.unmount()

    const compact = render(
      <EditorialStudioShell main={<div>主区</div>} mainAriaLabel="紧凑主区" stretchMain={false} />,
    )
    const compactRegion = screen.getByRole("region", { name: "紧凑主区" })
    expect(compactRegion.className).toContain("@container/main")
    expect(compactRegion.className).not.toContain("self-stretch")
    expect(compactRegion.className).not.toContain("flex-col")
    compact.unmount()
  })

  it("uses px-based @container/studio breakpoints and clamped rail tracks across shell grids and rails", () => {
    const { container, unmount } = render(
      <EditorialStudioShell
        testId="shell-px"
        leftRail={
          <EditorialCategoryNav
            title="导航"
            items={[{ id: "a", label: "条目 A" }]}
            activeId="a"
            onSelect={() => {}}
          />
        }
        rightRail={<div>右侧状态</div>}
        main={<div>主区</div>}
      />,
    )
    const html = container.innerHTML
    expect(html).toContain("@[768px]/studio:grid-cols-[clamp(180px,12rem,200px)_minmax(0,1fr)]")
    expect(html).toContain("@[1160px]/studio:grid-cols-[clamp(184px,12.5rem,204px)_minmax(0,1fr)_clamp(248px,16.5rem,268px)]")
    expect(html).toContain("@[1360px]/studio:grid-cols-[clamp(196px,13.5rem,220px)_minmax(0,1fr)_clamp(268px,18.5rem,296px)]")
    expect(html).toContain("@[1760px]/studio:grid-cols-[clamp(212px,14.5rem,240px)_minmax(0,1fr)_clamp(296px,20.5rem,332px)]")
    expect(html).toContain("@[1160px]/studio:gap-5")
    expect(html).toContain("@[1360px]/studio:px-6")
    expect(html).toContain("@[1600px]/studio:gap-6")
    expect(html).toContain("@[1600px]/studio:px-7")
    expect(html).toContain("@[1160px]/studio:col-span-1")
    expect(html).toContain("@[1160px]/studio:sticky")
    expect(html).not.toContain("@[1024px]/studio:sticky")
    expect(html).toContain("@[768px]/studio:min-h-full")
    expect(html).not.toMatch(/rem\]\/(studio|main)/)
    unmount()

    const leftOnly = render(
      <EditorialStudioShell leftRail={<div>左栏</div>} main={<div>主区</div>} />,
    )
    expect(leftOnly.container.innerHTML).toContain("@[1024px]/studio:grid-cols-[clamp(188px,13rem,212px)_minmax(0,1fr)]")
    expect(leftOnly.container.innerHTML).toContain("@[1760px]/studio:grid-cols-[clamp(216px,15rem,244px)_minmax(0,1fr)]")
    expect(leftOnly.container.innerHTML).not.toMatch(/rem\]\/(studio|main)/)
    leftOnly.unmount()

    const rightOnly = render(
      <EditorialStudioShell rightRail={<div>右栏</div>} main={<div>主区</div>} />,
    )
    expect(rightOnly.container.innerHTML).toContain("@[1024px]/studio:grid-cols-[minmax(0,1fr)_clamp(248px,17rem,276px)]")
    expect(rightOnly.container.innerHTML).toContain("@[1760px]/studio:grid-cols-[minmax(0,1fr)_clamp(296px,21rem,336px)]")
    expect(rightOnly.container.innerHTML).toContain("@[1024px]/studio:sticky")
    expect(rightOnly.container.innerHTML).not.toMatch(/rem\]\/(studio|main)/)
    rightOnly.unmount()
  })
})

describe("EditorialStudioBody", () => {
  afterEach(cleanup)

  it("renders scrollable @container/studio outer region without self-query and responsive inner content with contentClassName", () => {
    render(
      <EditorialStudioBody
        testId="studio-body"
        className="custom-body"
        contentClassName="custom-body-content"
      >
        <div data-testid="studio-body-child">正文内容</div>
      </EditorialStudioBody>,
    )
    const body = screen.getByTestId("studio-body")
    expect(body.className).toContain("@container/studio")
    expect(body.className).toContain("subtle-scroll")
    expect(body.className).toContain("min-h-0")
    expect(body.className).toContain("flex-1")
    expect(body.className).toContain("overflow-y-auto")
    expect(body.className).toContain("custom-body")
    expect(body.className).not.toContain("@[1360px]/studio")

    const inner = body.firstElementChild as HTMLElement | null
    expect(inner).not.toBeNull()
    expect(inner?.className).toContain("@[1360px]/studio:p-6")
    expect(inner?.className).toContain("custom-body-content")
    expect(screen.getByTestId("studio-body-child").textContent).toBe("正文内容")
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
    expect(screen.getByTestId("overview-tile-2").className).toContain("@[520px]/main:border-b-0")
    expect(g4.container.innerHTML).not.toMatch(/rem\]\/main/)
    g4.unmount()

    // 奇数 < 7（3 项，无 subtitle）
    const g3 = render(<EditorialOverviewGrid heading="三项门户" tiles={makeTiles(3, onTileClick)} />)
    expect(screen.getByTestId("overview-tile-2").className).toContain("@[520px]/main:border-b-0")
    g3.unmount()

    // 9 项（>= 7 且整除 3：lastThreeColRem === 0）
    const g9 = render(<EditorialOverviewGrid heading="九宫门户" tiles={makeTiles(9, onTileClick)} />)
    expect(screen.getByTestId("overview-tile-6").className).toContain("@[960px]/main:border-b-0")
    g9.unmount()

    // 10 项（>= 7 且余 1：idx=8 命中 isLastTwoColRow && !isLastThreeColRow）
    const g10 = render(<EditorialOverviewGrid heading="十项门户" tiles={makeTiles(10, onTileClick)} />)
    expect(screen.getByTestId("overview-tile-8").className).toContain("@[960px]/main:border-b")
    expect(screen.getByTestId("overview-tile-9").className).toContain("@[960px]/main:border-b-0")
    expect(g10.container.innerHTML).not.toMatch(/rem\]\/main/)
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
