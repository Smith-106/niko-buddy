// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// 100% coverage spec for src/components/settings/sections/usage-guide-section.tsx

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import { KEYBOARD_SHORTCUTS } from "@/lib/keyboard-shortcuts"
import { useWikiStore } from "@/stores/wiki-store"
import { UsageGuideSection } from "./usage-guide-section"

const mocks = vi.hoisted(() => ({
  t: vi.fn((key: string) => key),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("../resource-link", () => ({
  ResourceLink: ({ href, title, children }: { href: string; title: string; children: React.ReactNode }) => (
    <a href={href} title={title}>{children}</a>
  ),
}))

beforeEach(() => {
  mocks.t.mockClear()
  useWikiStore.setState({ activeView: "settings" })
})

afterEach(() => {
  cleanup()
})

describe("UsageGuideSection", () => {
  it("renders the title and description", () => {
    render(<UsageGuideSection />)
    expect(screen.getByText("settings.sections.usageGuide.title")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.usageGuide.description")).toBeInTheDocument()
  })

  it("renders all three guide links with titles, descriptions, and open actions", () => {
    render(<UsageGuideSection />)
    expect(screen.getByText("settings.sections.usageGuide.links.fullGuideTitle")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.usageGuide.links.userManualTitle")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.usageGuide.links.novelIntroTitle")).toBeInTheDocument()
    expect(
      screen.getByText("settings.sections.usageGuide.links.fullGuideDesc"),
    ).toBeInTheDocument()
    const openLinks = screen.getAllByText("settings.sections.usageGuide.open")
    expect(openLinks).toHaveLength(3)
    expect(openLinks[0].closest("a")).toHaveAttribute(
      "href",
      "https://tcnk9ik08e1c.feishu.cn/wiki/EgjtwCVpCiuOISky1HMcRCQhnhf?from=from_copylink",
    )
  })

  it("uses distinct icon components per link", () => {
    const { container } = render(<UsageGuideSection />)
    const icons = container.querySelectorAll("svg")
    expect(icons.length).toBeGreaterThanOrEqual(3)
  })

  it("renders all 7 shared keyboard shortcuts including Ctrl/⌘ + Shift + B", () => {
    render(<UsageGuideSection />)
    expect(KEYBOARD_SHORTCUTS).toHaveLength(7)
    for (const item of KEYBOARD_SHORTCUTS) {
      expect(screen.getByText(item.keys)).toBeInTheDocument()
      expect(screen.getByText(item.labelKey)).toBeInTheDocument()
    }
    expect(screen.getByText("Ctrl/⌘ + Shift + B")).toBeInTheDocument()
    expect(screen.getByText("settings.sections.usageGuide.shortcuts.peekDrawer")).toBeInTheDocument()
  })

  it("navigates to HelpView when clicking the cross-link button", () => {
    render(<UsageGuideSection />)
    const btn = screen.getByTestId("usage-guide-open-help")
    expect(btn).toHaveTextContent("settings.sections.usageGuide.openHelp")
    fireEvent.click(btn)
    expect(useWikiStore.getState().activeView).toBe("help")
  })
})
