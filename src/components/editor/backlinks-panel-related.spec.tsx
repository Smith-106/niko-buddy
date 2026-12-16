// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { BacklinksPanel } from "./backlinks-panel"

const mocks = vi.hoisted(() => ({
  loadBacklinksForPage: vi.fn(),
  findRelatedWikiPages: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/lib/wikilink-index", () => ({
  loadBacklinksForPage: mocks.loadBacklinksForPage,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    findRelatedWikiPages: mocks.findRelatedWikiPages,
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.loadBacklinksForPage.mockResolvedValue({ currentId: "c1", inLinks: [], outLinks: [] })
  mocks.findRelatedWikiPages.mockResolvedValue([])
})

afterEach(() => {
  cleanup()
})

describe("BacklinksPanel related wiki pages", () => {
  it("展示 findRelatedWikiPages 去重后的同源关联词条并支持点击跳转", async () => {
    const onNavigate = vi.fn()
    mocks.findRelatedWikiPages.mockResolvedValueOnce([
      "/proj/wiki/characters/lin.md",
      "/proj/wiki/locations/qingstone.md",
    ])
    render(
      <BacklinksPanel
        projectPath="/proj"
        filePath="/proj/wiki/characters/lin.md"
        variant="drawer"
        onNavigate={onNavigate}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("backlinks-related-section")).toBeTruthy()
    })
    expect(mocks.findRelatedWikiPages).toHaveBeenCalledWith("/proj", "lin")
    expect(screen.queryByTestId("backlink-related-lin")).toBeNull()

    fireEvent.click(screen.getByTestId("backlink-related-qingstone"))
    expect(onNavigate).toHaveBeenCalledWith("/proj/wiki/locations/qingstone.md")
  })

  it("findRelatedWikiPages 异常时安全降级为空态而不阻断双链渲染", async () => {
    mocks.findRelatedWikiPages.mockRejectedValueOnce(new Error("ipc down"))
    render(
      <BacklinksPanel
        projectPath="/proj"
        filePath="/proj/wiki/characters/lin.md"
        variant="drawer"
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("backlinks-empty")).toBeTruthy()
    })
    expect(screen.queryByTestId("backlinks-related-section")).toBeNull()
  })
})
