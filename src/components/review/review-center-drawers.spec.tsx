// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"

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

import { ReviewCenterDrawers, type CraftTab } from "./review-center-drawers"

setupDomGlobals()

afterEach(() => {
  cleanup()
})

function DrawerHarness({
  drawer,
  onCraftChange,
  onClose,
}: {
  drawer: "craft"
  onCraftChange?: (tab: CraftTab) => void
  onClose?: () => void
}) {
  const [craftTab, setCraftTab] = useState<CraftTab>("arc-workbench")

  return (
    <ReviewCenterDrawers
      activeDrawer={drawer}
      craftTab={craftTab}
      projectPath="/book"
      wishProfile={null}
      onCraftTabChange={(next) => {
        setCraftTab(next)
        onCraftChange?.(next)
      }}
      onCloseDrawer={() => onClose?.()}
    />
  )
}

describe("ReviewCenterDrawers · REV2-030 WAI-ARIA tablist/tabpanel 契约", () => {
  it("craft 抽屉具备完整 tablist/tab/tabpanel 配对与键盘导航，并支持 Escape 关闭", () => {
    const onCraftChange = vi.fn()
    const onClose = vi.fn()
    render(<DrawerHarness drawer="craft" onCraftChange={onCraftChange} onClose={onClose} />)

    const tablist = screen.getByRole("tablist")
    expect(tablist.getAttribute("aria-label")).toBeTruthy()
    const tabs = screen.getAllByRole("tab")
    expect(tabs).toHaveLength(7)

    const [arcTab, thrillTab, , , styleTab, l9Tab, editorialTab] = tabs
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
    expect(onCraftChange).toHaveBeenLastCalledWith("editorial-review")
    expect(document.activeElement).toBe(editorialTab)

    fireEvent.keyDown(editorialTab, { key: "ArrowLeft" })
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
