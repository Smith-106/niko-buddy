// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"

const mockReadFile = vi.fn(async (_path: string) => "")
const mockFindChapterFileByNumber = vi.fn(async (_projectPath: string, _chapterNumber: number): Promise<string | null> => null)
const mockListChapterDrafts = vi.fn(async (_projectPath: string): Promise<Array<{ id: string; chapterName: string; content: string; createdAt: number; status: "draft" }>> => [])
let mockSelectedReviewFilePath: string | null = null

const mockDrawerListAnnotations = vi.fn(async () => [
  {
    id: "ann-drawer-1",
    chapterNumber: 12,
    lineStart: 1,
    lineEnd: 1,
    quote: "旧版台词",
    category: "wording" as const,
    severity: "p1" as const,
    comment: "收紧语气",
    suggestedReplacement: "新版台词",
    status: "open" as const,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
  },
])
const mockDrawerCompilePatchPlan = vi.fn(async (_projectPath: string, options: { chapterNumber: number; draftContent: string; draftSha256: string }) => ({
  chapterNumber: options.chapterNumber,
  expectedSha256: options.draftSha256,
  edits: [{ find: "旧版台词", replace: "新版台词" }],
  editOrigins: [{ annotationId: "ann-drawer-1", lineStart: 1, lineEnd: 1, severity: "p1" as const }],
  manualGuidance: [],
  unmatchedAnnotations: [],
  readyForDraftPatch: true,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (path: string) => mockReadFile(path),
  }
})
vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: { selectedReviewFilePath: string | null }) => unknown) =>
    selector({ selectedReviewFilePath: mockSelectedReviewFilePath }),
}))
vi.mock("@/lib/novel/chapter", async () => {
  const actual = await vi.importActual<typeof import("@/lib/novel/chapter")>("@/lib/novel/chapter")
  return {
    ...actual,
    findChapterFileByNumber: (projectPath: string, chapterNumber: number) =>
      mockFindChapterFileByNumber(projectPath, chapterNumber),
    listChapterDrafts: (projectPath: string) => mockListChapterDrafts(projectPath),
  }
})
vi.mock("@/lib/novel/review", () => ({
  listEditorialAnnotations: () => mockDrawerListAnnotations(),
  upsertEditorialAnnotation: vi.fn(),
  resolveEditorialAnnotation: vi.fn(),
  compileEditorialPatchPlan: (projectPath: string, options: { chapterNumber: number; draftContent: string; draftSha256: string }) =>
    mockDrawerCompilePatchPlan(projectPath, options),
  analyzeTtsReadability: (text: string) => ({
    score: 100,
    passed: true,
    totalChars: text.length,
    estimatedReadSeconds: 1,
    issueCounts: { tongue_twister: 0, stutter_repeat: 0, long_breath_clause: 0, homophone_confusion: 0 },
    issues: [],
  }),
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

import { LazySixDimRadarChart, ReviewCenterDrawers, type CraftTab } from "./review-center-drawers"

setupDomGlobals()

beforeEach(() => {
  mockSelectedReviewFilePath = null
  vi.clearAllMocks()
})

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

describe("ReviewCenterDrawers · Issue #151 EditorialReviewDrawerTab 与 LazySixDimRadarChart", () => {
  it("非章号文件不再强转第 1 章，直接展示优雅跳过提示且不读盘", () => {
    mockSelectedReviewFilePath = "/book/notes.md"
    render(
      <ReviewCenterDrawers
        activeDrawer="craft"
        craftTab="editorial-review"
        projectPath="/book"
        wishProfile={null}
        onCraftTabChange={vi.fn()}
        onCloseDrawer={vi.fn()}
      />,
    )

    expect(screen.getByTestId("editorial-drawer-no-chapter")).toBeInTheDocument()
    expect(mockReadFile).not.toHaveBeenCalled()
  })

  it("切换文件立即进入加载态并拦截慢响应竞态，同时透传对比基线与施工单回调", async () => {
    const slowCh12Deferred: { resolve?: (text: string) => void } = {}
    mockReadFile.mockImplementation(async (path: string) => {
      if (path.includes("ch12")) {
        return await new Promise<string>((resolve) => {
          slowCh12Deferred.resolve = resolve
        })
      }
      if (path.includes("ch13")) {
        return "旧版台词\n第十三章正文。"
      }
      return ""
    })
    mockListChapterDrafts.mockResolvedValue([
      {
        id: "draft-13",
        chapterName: "第13章",
        content: "基线台词\n第十三章基线。",
        createdAt: 100,
        status: "draft",
      },
    ])

    const onPatchPlanCompiled = vi.fn()
    mockSelectedReviewFilePath = "/book/QM/chapters/ch12.md"
    const { rerender } = render(
      <ReviewCenterDrawers
        activeDrawer="craft"
        craftTab="editorial-review"
        projectPath="/book"
        wishProfile={null}
        onPatchPlanCompiled={onPatchPlanCompiled}
        onCraftTabChange={vi.fn()}
        onCloseDrawer={vi.fn()}
      />,
    )

    expect(screen.getByTestId("editorial-drawer-loading")).toBeInTheDocument()

    // 在 Ch.12 尚未读完前立刻切换到 Ch.13
    mockSelectedReviewFilePath = "/book/QM/chapters/ch13.md"
    rerender(
      <ReviewCenterDrawers
        activeDrawer="craft"
        craftTab="editorial-review"
        projectPath="/book"
        wishProfile={null}
        onPatchPlanCompiled={onPatchPlanCompiled}
        onCraftTabChange={vi.fn()}
        onCloseDrawer={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("editorial-diff-toggle")).toBeInTheDocument()
    })

    // 迟到的 Ch.12 文本此时返回，不得污染已加载的 Ch.13
    slowCh12Deferred.resolve?.("已过期的第12章内容")
    fireEvent.click(screen.getByTestId("editorial-diff-toggle"))
    expect(screen.getByTestId("editorial-diff-viewer")).toHaveTextContent("第十三章基线。")
    expect(screen.getByTestId("editorial-diff-viewer")).toHaveTextContent("第十三章正文。")
    expect(screen.getByTestId("editorial-diff-viewer")).not.toHaveTextContent("已过期的第12章内容")

    // 编译施工单后应触发 onPatchPlanCompiled 并展示抽屉级操作条
    fireEvent.click(screen.getByTestId("compile-patch-plan-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("editorial-drawer-patch-actions")).toBeInTheDocument()
    })
    expect(screen.getByTestId("editorial-drawer-copy-plan-btn")).toBeInTheDocument()
    expect(onPatchPlanCompiled).toHaveBeenCalledTimes(1)
  })

  it("保留导出 LazySixDimRadarChart 且可正常渲染", () => {
    expect(typeof LazySixDimRadarChart).toBe("function")
    const { container } = render(
      <LazySixDimRadarChart scores={{ thrill: 9.1, pacing: 9.0 }} fallbackLabel="loading-radar" />,
    )
    expect(container.firstChild).not.toBeNull()
  })
})
