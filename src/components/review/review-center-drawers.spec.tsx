// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, waitFor } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"

const mockReadFile = vi.fn(async (_path: string) => "")
const mockFindChapterFileByNumber = vi.fn(async (_projectPath: string, _chapterNumber: number): Promise<string | null> => null)
const mockListChapterDrafts = vi.fn(
  async (_projectPath: string): Promise<Array<{ id: string; chapterName: string; content: string; createdAt: number; status: "draft" | "saved" }>> => [],
)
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

vi.mock("@/components/novel/craft/thrill-dashboard", () => ({
  ThrillDashboard: () => <div data-testid="drawer-thrill-dashboard" />,
}))
vi.mock("@/components/novel/style-radar-panel", () => ({
  StyleRadarPanel: () => <div data-testid="drawer-style-radar" />,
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
  const [craftTab, setCraftTab] = useState<CraftTab>("thrill-dashboard")

  return (
    <ReviewCenterDrawers
      activeDrawer={drawer}
      craftTab={craftTab}
      projectPath="/book"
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
    expect(tabs).toHaveLength(3)

    const [thrillTab, styleTab, editorialTab] = tabs
    const panel = screen.getByRole("tabpanel")
    expect(thrillTab).toHaveAttribute("aria-selected", "true")
    expect(thrillTab).toHaveAttribute("tabindex", "0")
    expect(thrillTab).toHaveAttribute("aria-controls", panel.id)
    expect(panel).toHaveAttribute("aria-labelledby", thrillTab.id)
    expect(styleTab).not.toHaveAttribute("aria-controls")
    expect(screen.getByTestId("drawer-thrill-dashboard")).toBeInTheDocument()

    thrillTab.focus()
    fireEvent.keyDown(thrillTab, { key: "ArrowRight" })
    expect(onCraftChange).toHaveBeenLastCalledWith("style-radar")
    expect(document.activeElement).toBe(styleTab)
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", styleTab.id)
    expect(screen.getByTestId("drawer-style-radar")).toBeInTheDocument()

    fireEvent.keyDown(styleTab, { key: "End" })
    expect(onCraftChange).toHaveBeenLastCalledWith("editorial-review")
    expect(document.activeElement).toBe(editorialTab)

    fireEvent.keyDown(editorialTab, { key: "ArrowLeft" })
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
    const diffViewer = screen.getByTestId("editorial-diff-viewer")
    expect(diffViewer).toHaveTextContent("第十三章基线。")
    expect(diffViewer).toHaveTextContent("第十三章正文。")
    expect(diffViewer).not.toHaveTextContent("已过期的第12章内容")
    // Issue #184 F-05：正式章为旧版 (-)，待审草稿为新版 (+)，不反转增删极性
    const removedLines = Array.from(diffViewer.querySelectorAll('[data-diff-kind="removed"]')).map((n) => n.textContent ?? "")
    const addedLines = Array.from(diffViewer.querySelectorAll('[data-diff-kind="added"]')).map((n) => n.textContent ?? "")
    expect(removedLines.some((line) => line.includes("第十三章正文。"))).toBe(true)
    expect(addedLines.some((line) => line.includes("第十三章基线。"))).toBe(true)
    expect(screen.getByTestId("editorial-diff-direction")).toBeInTheDocument()

    // 编译施工单后应触发 onPatchPlanCompiled，且仅渲染面板内唯一施工单卡片（无重复抽屉操作条）
    fireEvent.click(screen.getByTestId("compile-patch-plan-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("editorial-patch-plan-preview")).toBeInTheDocument()
    })
    expect(screen.getAllByTestId("editorial-patch-plan-preview")).toHaveLength(1)
    expect(screen.getByTestId("patch-plan-copy-btn")).toBeInTheDocument()
    expect(screen.queryByTestId("editorial-drawer-patch-actions")).not.toBeInTheDocument()
    expect(screen.queryByTestId("editorial-drawer-copy-plan-btn")).not.toBeInTheDocument()
    expect(onPatchPlanCompiled).toHaveBeenCalledTimes(1)
  })

  it("Issue #184 F-05: 选中草稿对照正式章时正式章为旧版(-)、草稿为新版(+)；选中正式章对照已采纳草稿快照时快照为旧版(-)", async () => {
    // 1. 选中草稿文件 -> 正式章为旧版 (-)，当前草稿为新版 (+)
    mockSelectedReviewFilePath = "/book/.qm-drafts/ch13.draft.md"
    mockFindChapterFileByNumber.mockResolvedValue("/book/QM/chapters/ch13.md")
    mockReadFile.mockImplementation(async (path: string) => {
      if (path.includes(".draft.md")) return "草稿新增句。"
      if (path.includes("chapters/ch13.md")) return "正式章原句。"
      return ""
    })

    const { rerender } = render(
      <ReviewCenterDrawers
        activeDrawer="craft"
        craftTab="editorial-review"
        projectPath="/book"
        onCraftTabChange={vi.fn()}
        onCloseDrawer={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("editorial-diff-toggle")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("editorial-diff-toggle"))
    let diffViewer = screen.getByTestId("editorial-diff-viewer")
    expect(diffViewer.querySelector('[data-diff-kind="removed"]')?.textContent).toContain("正式章原句。")
    expect(diffViewer.querySelector('[data-diff-kind="added"]')?.textContent).toContain("草稿新增句。")

    // 2. 选中正式章且仅有 status="saved" 历史草稿快照 -> 快照为旧版 (-)，当前正式章为新版 (+)
    mockSelectedReviewFilePath = "/book/QM/chapters/ch14.md"
    mockReadFile.mockResolvedValue("手工修订后的正式章。")
    mockListChapterDrafts.mockResolvedValue([
      {
        id: "draft-14-saved",
        chapterName: "第14章",
        content: "早期已采纳草稿快照。",
        createdAt: 200,
        status: "saved",
      },
    ])
    rerender(
      <ReviewCenterDrawers
        activeDrawer="craft"
        craftTab="editorial-review"
        projectPath="/book"
        onCraftTabChange={vi.fn()}
        onCloseDrawer={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("editorial-diff-toggle")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("editorial-diff-toggle"))
    diffViewer = screen.getByTestId("editorial-diff-viewer")
    expect(diffViewer.querySelector('[data-diff-kind="removed"]')?.textContent).toContain("早期已采纳草稿快照。")
    expect(diffViewer.querySelector('[data-diff-kind="added"]')?.textContent).toContain("手工修订后的正式章。")
  })

  it("Issue #184 F-05: 抽屉内施工单复制遇剪贴板拒绝时不抛出未捕获异常并展示错误告警", async () => {
    const originalClipboard = navigator.clipboard
    const writeText = vi.fn(async () => {
      throw new Error("permission denied")
    })
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    try {
      mockSelectedReviewFilePath = "/book/QM/chapters/ch12.md"
      mockReadFile.mockResolvedValue("旧版台词")
      mockListChapterDrafts.mockResolvedValue([])

      render(
        <ReviewCenterDrawers
          activeDrawer="craft"
          craftTab="editorial-review"
          projectPath="/book"
          onCraftTabChange={vi.fn()}
          onCloseDrawer={vi.fn()}
        />,
      )

      await waitFor(() => expect(screen.getByTestId("compile-patch-plan-btn")).toBeInTheDocument())
      fireEvent.click(screen.getByTestId("compile-patch-plan-btn"))
      await waitFor(() => expect(screen.getByTestId("patch-plan-copy-btn")).toBeInTheDocument())

      fireEvent.click(screen.getByTestId("patch-plan-copy-btn"))
      const alert = await screen.findByTestId("patch-plan-copy-error")
      expect(alert).toHaveAttribute("role", "alert")
      expect(alert.textContent).toContain("permission denied")
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      })
    }
  })

  it("保留导出 LazySixDimRadarChart 且可正常渲染", () => {
    expect(typeof LazySixDimRadarChart).toBe("function")
    const { container } = render(
      <LazySixDimRadarChart scores={{ thrill: 9.1, pacing: 9.0 }} fallbackLabel="loading-radar" />,
    )
    expect(container.firstChild).not.toBeNull()
  })

  it("#160.3: .qm-drafts 时间戳草稿从 frontmatter chapter_name 解析真实章号而非 13 位时间戳", async () => {
    mockSelectedReviewFilePath = "/book/.qm-drafts/draft_1767000000000_ab12cd.md"
    mockFindChapterFileByNumber.mockResolvedValue("/book/QM/chapters/chapter-015.md")
    mockReadFile.mockImplementation(async (path: string) => {
      if (path.includes("draft_1767000000000_ab12cd.md")) {
        return '---\ndraft_id: draft_1767000000000_ab12cd\nchapter_name: "第15章 破局"\nstatus: draft\n---\n\n草稿新版正文。'
      }
      if (path.includes("chapter-015.md")) return "第15章正式基线。"
      return ""
    })

    render(
      <ReviewCenterDrawers
        activeDrawer="craft"
        craftTab="editorial-review"
        projectPath="/book"
        onCraftTabChange={vi.fn()}
        onCloseDrawer={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("editorial-diff-toggle")).toBeInTheDocument())
    expect(mockFindChapterFileByNumber).toHaveBeenCalledWith("/book", 15)
    expect(mockFindChapterFileByNumber).not.toHaveBeenCalledWith("/book", 1767000000000)
  })
})
