// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"

vi.mock("@/components/novel/corkboard-view", () => ({
  CorkboardView: () => <div data-testid="drawer-corkboard" />,
}))
vi.mock("@/components/novel/plotgrid-view", () => ({
  PlotgridView: () => <div data-testid="drawer-plotgrid" />,
}))
vi.mock("@/components/novel/timeline-view", () => ({
  TimelineView: () => <div data-testid="drawer-timeline" />,
}))
vi.mock("@/components/novel/craft/arc-workbench", () => ({
  ArcWorkbench: () => <div data-testid="drawer-arc-workbench" />,
}))
vi.mock("@/components/novel/craft/thrill-dashboard", () => ({
  ThrillDashboard: () => <div data-testid="drawer-thrill-dashboard" />,
}))
vi.mock("@/components/novel/craft/technique-panel", () => ({
  TechniquePanel: () => <div data-testid="drawer-technique-panel" />,
}))
vi.mock("@/components/novel/wish-drive", () => ({
  WishDrive: () => <div data-testid="drawer-wish-drive" />,
}))
vi.mock("@/components/novel/style-radar-panel", () => ({
  StyleRadarPanel: () => <div data-testid="drawer-style-radar" />,
}))
vi.mock("./l9-calibration-report-panel", () => ({
  L9CalibrationReportPanel: () => <div data-testid="drawer-l9-calibration" />,
}))

import { ReviewCenterDrawers, type CraftTab, type StoryboardTab } from "./review-center-drawers"

setupDomGlobals()

afterEach(() => {
  cleanup()
})

function DrawerHarness({
  drawer,
  onStoryboardChange,
  onCraftChange,
  onClose,
}: {
  drawer: "storyboard" | "craft"
  onStoryboardChange?: (tab: StoryboardTab) => void
  onCraftChange?: (tab: CraftTab) => void
  onClose?: () => void
}) {
  const [storyboardTab, setStoryboardTab] = useState<StoryboardTab>("corkboard")
  const [craftTab, setCraftTab] = useState<CraftTab>("arc-workbench")

  return (
    <ReviewCenterDrawers
      activeDrawer={drawer}
      storyboardTab={storyboardTab}
      craftTab={craftTab}
      projectPath="/book"
      wishProfile={null}
      onStoryboardTabChange={(next) => {
        setStoryboardTab(next)
        onStoryboardChange?.(next)
      }}
      onCraftTabChange={(next) => {
        setCraftTab(next)
        onCraftChange?.(next)
      }}
      onCloseDrawer={() => onClose?.()}
    />
  )
}

describe("ReviewCenterDrawers · REV2-030 WAI-ARIA tablist/tabpanel 契约", () => {
  it("storyboard 抽屉具备完整 tablist/tab/tabpanel 配对与键盘导航", () => {
    const onStoryboardChange = vi.fn()
    render(<DrawerHarness drawer="storyboard" onStoryboardChange={onStoryboardChange} />)

    const tablist = screen.getByRole("tablist")
    expect(tablist.getAttribute("aria-label")).toBeTruthy()
    const tabs = screen.getAllByRole("tab")
    expect(tabs).toHaveLength(3)

    const [corkTab, plotTab, timelineTab] = tabs
    const panel = screen.getByRole("tabpanel")
    expect(corkTab).toHaveAttribute("aria-selected", "true")
    expect(corkTab).toHaveAttribute("tabindex", "0")
    expect(corkTab).toHaveAttribute("aria-controls", panel.id)
    expect(panel).toHaveAttribute("aria-labelledby", corkTab.id)
    expect(plotTab).toHaveAttribute("aria-selected", "false")
    expect(plotTab).toHaveAttribute("tabindex", "-1")
    expect(plotTab).not.toHaveAttribute("aria-controls")

    corkTab.focus()
    fireEvent.keyDown(corkTab, { key: "ArrowRight" })
    expect(onStoryboardChange).toHaveBeenLastCalledWith("plotgrid")
    expect(document.activeElement).toBe(plotTab)
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", plotTab.id)
    expect(screen.getByTestId("drawer-plotgrid")).toBeInTheDocument()

    fireEvent.keyDown(plotTab, { key: "End" })
    expect(onStoryboardChange).toHaveBeenLastCalledWith("timeline")
    expect(document.activeElement).toBe(timelineTab)
    expect(screen.getByTestId("drawer-timeline")).toBeInTheDocument()

    fireEvent.keyDown(timelineTab, { key: "Home" })
    expect(onStoryboardChange).toHaveBeenLastCalledWith("corkboard")
    expect(document.activeElement).toBe(corkTab)
  })

  it("craft 抽屉具备完整 tablist/tab/tabpanel 配对与键盘导航，并支持 Escape 关闭", () => {
    const onCraftChange = vi.fn()
    const onClose = vi.fn()
    render(<DrawerHarness drawer="craft" onCraftChange={onCraftChange} onClose={onClose} />)

    const tablist = screen.getByRole("tablist")
    expect(tablist.getAttribute("aria-label")).toBeTruthy()
    const tabs = screen.getAllByRole("tab")
    expect(tabs).toHaveLength(6)

    const [arcTab, thrillTab, , , styleTab, l9Tab] = tabs
    const panel = screen.getByRole("tabpanel")
    expect(arcTab).toHaveAttribute("aria-selected", "true")
    expect(arcTab).toHaveAttribute("tabindex", "0")
    expect(arcTab).toHaveAttribute("aria-controls", panel.id)
    expect(panel).toHaveAttribute("aria-labelledby", arcTab.id)
    expect(thrillTab).not.toHaveAttribute("aria-controls")

    arcTab.focus()
    fireEvent.keyDown(arcTab, { key: "ArrowRight" })
    expect(onCraftChange).toHaveBeenLastCalledWith("thrill-dashboard")
    expect(document.activeElement).toBe(thrillTab)
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", thrillTab.id)
    expect(screen.getByTestId("drawer-thrill-dashboard")).toBeInTheDocument()

    fireEvent.keyDown(thrillTab, { key: "End" })
    expect(onCraftChange).toHaveBeenLastCalledWith("l9-calibration")
    expect(document.activeElement).toBe(l9Tab)
    expect(screen.getByTestId("drawer-l9-calibration")).toBeInTheDocument()

    fireEvent.keyDown(l9Tab, { key: "ArrowLeft" })
    expect(onCraftChange).toHaveBeenLastCalledWith("style-radar")
    expect(document.activeElement).toBe(styleTab)
    expect(screen.getByTestId("drawer-style-radar")).toBeInTheDocument()

    fireEvent.keyDown(window, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
