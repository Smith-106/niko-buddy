// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"

vi.mock("./corkboard-view", () => ({
  CorkboardView: () => <div data-testid="mock-corkboard">corkboard</div>,
}))

vi.mock("./plotgrid-view", () => ({
  PlotgridView: () => <div data-testid="mock-plotgrid">plotgrid</div>,
}))

vi.mock("./timeline-view", () => ({
  TimelineView: () => <div data-testid="mock-timeline">timeline</div>,
}))

import { StoryboardStudioView } from "./storyboard-studio-view"

setupDomGlobals()

afterEach(() => {
  cleanup()
})

describe("StoryboardStudioView · REV2-030 WAI-ARIA tablist/tabpanel 契约", () => {
  it("tablist 具备 aria-label、roving tabIndex、成对 tabpanel 与键盘导航", () => {
    const onTabChange = vi.fn()
    render(<StoryboardStudioView onTabChange={onTabChange} />)

    const tablist = screen.getByRole("tablist")
    expect(tablist.getAttribute("aria-label")).toBeTruthy()
    expect(tablist).toHaveAttribute("aria-orientation", "horizontal")

    const corkboardTab = screen.getByTestId("storyboard-studio-tab-corkboard")
    const plotgridTab = screen.getByTestId("storyboard-studio-tab-plotgrid")
    const timelineTab = screen.getByTestId("storyboard-studio-tab-timeline")
    const panel = screen.getByRole("tabpanel")

    expect(corkboardTab).toHaveAttribute("aria-selected", "true")
    expect(corkboardTab).toHaveAttribute("tabindex", "0")
    expect(corkboardTab).toHaveAttribute("aria-controls", panel.id)
    expect(panel).toHaveAttribute("aria-labelledby", corkboardTab.id)
    expect(plotgridTab).toHaveAttribute("tabindex", "-1")
    expect(plotgridTab).not.toHaveAttribute("aria-controls")
    expect(screen.getByTestId("mock-corkboard")).toBeInTheDocument()

    // ArrowRight -> plotgrid
    corkboardTab.focus()
    fireEvent.keyDown(corkboardTab, { key: "ArrowRight" })
    expect(onTabChange).toHaveBeenLastCalledWith("plotgrid")
    expect(document.activeElement).toBe(plotgridTab)
    expect(plotgridTab).toHaveAttribute("aria-selected", "true")
    expect(plotgridTab).toHaveAttribute("tabindex", "0")
    const plotPanel = screen.getByRole("tabpanel")
    expect(plotgridTab).toHaveAttribute("aria-controls", plotPanel.id)
    expect(plotPanel).toHaveAttribute("aria-labelledby", plotgridTab.id)
    expect(screen.getByTestId("mock-plotgrid")).toBeInTheDocument()

    // End -> timeline
    fireEvent.keyDown(plotgridTab, { key: "End" })
    expect(onTabChange).toHaveBeenLastCalledWith("timeline")
    expect(document.activeElement).toBe(timelineTab)
    expect(screen.getByTestId("mock-timeline")).toBeInTheDocument()

    // Home -> corkboard
    fireEvent.keyDown(timelineTab, { key: "Home" })
    expect(onTabChange).toHaveBeenLastCalledWith("corkboard")
    expect(document.activeElement).toBe(corkboardTab)

    // ArrowLeft 环绕 -> timeline
    fireEvent.keyDown(corkboardTab, { key: "ArrowLeft" })
    expect(onTabChange).toHaveBeenLastCalledWith("timeline")
    expect(document.activeElement).toBe(timelineTab)
  })
})
