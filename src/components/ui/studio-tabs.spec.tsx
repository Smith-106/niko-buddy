// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"
import {
  getPanelId,
  getTabId,
  sanitizeStudioTabSegment,
  useStudioTabs,
  type StudioTabsOrientation,
} from "./studio-tabs"

setupDomGlobals()

afterEach(() => {
  cleanup()
})

type DemoTab = "alpha" | "beta" | "gamma"
const DEMO_IDS: readonly DemoTab[] = ["alpha", "beta", "gamma"]

function DemoTabsHarness({
  initialTab = "alpha",
  orientation = "horizontal",
  panelMounted = true,
  sharedPanelId,
  idPrefix,
  onSelectSpy,
}: {
  initialTab?: DemoTab
  orientation?: StudioTabsOrientation
  panelMounted?: boolean
  sharedPanelId?: string
  idPrefix?: string
  onSelectSpy?: (id: DemoTab) => void
}) {
  const [active, setActive] = useState<DemoTab>(initialTab)
  const tabs = useStudioTabs<DemoTab>({
    ids: DEMO_IDS,
    activeId: active,
    onSelect: (next) => {
      setActive(next)
      onSelectSpy?.(next)
    },
    orientation,
    panelMounted,
    sharedPanelId,
    idPrefix,
  })

  return (
    <div>
      <div {...tabs.getTabListProps("Demo Tabs")}>
        {DEMO_IDS.map((id) => (
          <button key={id} {...tabs.getTabProps(id)} data-testid={`tab-${id}`}>
            {id}
          </button>
        ))}
      </div>
      {panelMounted ? (
        <div {...tabs.getTabPanelProps(active)} data-testid="active-panel">
          Panel {active}
        </div>
      ) : null}
    </div>
  )
}

describe("studio-tabs WAI-ARIA 原语", () => {
  it("getTabId / getPanelId 对普通键与特殊字符保持确定性且无冲突", () => {
    expect(getTabId("studio", "context")).toBe("studio-tab-context")
    expect(getPanelId("studio", "context")).toBe("studio-panel-context")
    expect(getPanelId("studio")).toBe("studio-panel")
    expect(sanitizeStudioTabSegment("a b")).not.toBe(sanitizeStudioTabSegment("a_b"))
    expect(getTabId("s", "角色 A")).toBe(getTabId("s", "角色 A"))
    expect(getTabId("s", "角色 A")).not.toBe(getTabId("s", "角色 B"))
  })

  it("提供完整 tablist/tab/tabpanel 配对、roving tabIndex 与 ArrowLeft/ArrowRight/Home/End 键盘导航", () => {
    const onSelect = vi.fn()
    render(<DemoTabsHarness idPrefix="demo" onSelectSpy={onSelect} />)

    const tablist = screen.getByRole("tablist", { name: "Demo Tabs" })
    expect(tablist).toHaveAttribute("aria-orientation", "horizontal")

    const alpha = screen.getByTestId("tab-alpha")
    const beta = screen.getByTestId("tab-beta")
    const gamma = screen.getByTestId("tab-gamma")
    const panel = screen.getByRole("tabpanel")

    expect(alpha).toHaveAttribute("id", "demo-tab-alpha")
    expect(alpha).toHaveAttribute("aria-selected", "true")
    expect(alpha).toHaveAttribute("tabindex", "0")
    expect(alpha).toHaveAttribute("aria-controls", "demo-panel-alpha")

    // 非激活且面板未挂载的 tab 不应带有悬空 aria-controls
    expect(beta).toHaveAttribute("aria-selected", "false")
    expect(beta).toHaveAttribute("tabindex", "-1")
    expect(beta).not.toHaveAttribute("aria-controls")
    expect(gamma).not.toHaveAttribute("aria-controls")

    expect(panel).toHaveAttribute("id", "demo-panel-alpha")
    expect(panel).toHaveAttribute("aria-labelledby", "demo-tab-alpha")

    // ArrowRight -> beta 并转移焦点
    alpha.focus()
    fireEvent.keyDown(alpha, { key: "ArrowRight" })
    expect(onSelect).toHaveBeenLastCalledWith("beta")
    expect(document.activeElement).toBe(beta)
    expect(beta).toHaveAttribute("aria-selected", "true")
    expect(beta).toHaveAttribute("tabindex", "0")
    expect(alpha).toHaveAttribute("tabindex", "-1")
    expect(screen.getByRole("tabpanel")).toHaveAttribute("id", "demo-panel-beta")
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", "demo-tab-beta")

    // End -> gamma
    fireEvent.keyDown(beta, { key: "End" })
    expect(onSelect).toHaveBeenLastCalledWith("gamma")
    expect(document.activeElement).toBe(gamma)

    // ArrowRight 环绕 -> alpha
    fireEvent.keyDown(gamma, { key: "ArrowRight" })
    expect(onSelect).toHaveBeenLastCalledWith("alpha")
    expect(document.activeElement).toBe(alpha)

    // ArrowLeft 反向环绕 -> gamma
    fireEvent.keyDown(alpha, { key: "ArrowLeft" })
    expect(onSelect).toHaveBeenLastCalledWith("gamma")
    expect(document.activeElement).toBe(gamma)

    // Home -> alpha
    fireEvent.keyDown(gamma, { key: "Home" })
    expect(onSelect).toHaveBeenLastCalledWith("alpha")
    expect(document.activeElement).toBe(alpha)
  })

  it("纵向模式支持 ArrowDown/ArrowUp 并在 panelMounted=false 时省略 aria-controls", () => {
    const { rerender } = render(
      <DemoTabsHarness
        orientation="vertical"
        sharedPanelId="shared-panel"
        panelMounted={true}
      />,
    )

    expect(screen.getByRole("tablist")).toHaveAttribute("aria-orientation", "vertical")
    expect(screen.getByTestId("tab-alpha")).toHaveAttribute("aria-controls", "shared-panel")
    expect(screen.getByTestId("tab-beta")).toHaveAttribute("aria-controls", "shared-panel")
    expect(screen.getByRole("tabpanel")).toHaveAttribute("id", "shared-panel")

    fireEvent.keyDown(screen.getByTestId("tab-alpha"), { key: "ArrowDown" })
    expect(screen.getByTestId("tab-beta")).toHaveAttribute("aria-selected", "true")
    fireEvent.keyDown(screen.getByTestId("tab-beta"), { key: "ArrowUp" })
    expect(screen.getByTestId("tab-alpha")).toHaveAttribute("aria-selected", "true")

    rerender(
      <DemoTabsHarness
        orientation="vertical"
        sharedPanelId="shared-panel"
        panelMounted={false}
      />,
    )
    expect(screen.queryByRole("tabpanel")).toBeNull()
    expect(screen.getByTestId("tab-alpha")).not.toHaveAttribute("aria-controls")
    expect(screen.getByTestId("tab-beta")).not.toHaveAttribute("aria-controls")
    expect(screen.getByTestId("tab-gamma")).not.toHaveAttribute("aria-controls")
  })
})
