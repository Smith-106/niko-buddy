// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { renderToStaticMarkup } from "react-dom/server"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { NovelSessionStatus } from "@/lib/novel/control-plane"

let mockProject: { name: string; path?: string } | null = { name: "测试长篇" }
let mockNovelMode = true
const setActiveView = vi.fn()
const openBookOptimization = vi.fn()
const navigateWithReturn = vi.fn()
const setSelectedSoulTab = vi.fn()

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (sel: (s: unknown) => unknown) =>
    sel({
      project: mockProject,
      novelMode: mockNovelMode,
      dataVersion: 1,
      setActiveView,
      openBookOptimization,
      navigateWithReturn,
      setSelectedSoulTab,
    }),
}))

import {
  deriveWorkbenchCreationProgress,
  loadWorkbenchCreationProgress,
} from "./workbench-creation-stepper"
import {
  WorkbenchAgentModePanel,
  WorkbenchCanvasModePanel,
  WorkbenchCraftToolbox,
  WorkbenchCreationStepper,
  WorkbenchModeTabs,
  WorkbenchNoProjectHero,
} from "./workbench-mode-studio"
import { WorkbenchView } from "./workbench-view"

setupDomGlobals()

function makeStatus(overrides: Partial<NovelSessionStatus>): NovelSessionStatus {
  return {
    schema_version: 1,
    session_id: "sess-1",
    updated_at: "2026-12-10T10:00:00Z",
    status: "running",
    ...overrides,
  } as NovelSessionStatus
}

describe("workbench-creation-stepper 纯推导与 Draft-first / R-04 语义", () => {
  afterEach(() => cleanup())

  it("无项目时全部 7 步均为 pending 且 completedSteps=0", () => {
    const progress = deriveWorkbenchCreationProgress({
      hasProject: false,
      loaded: true,
      entityCount: 0,
      characterCount: 0,
      outlineCount: 0,
      chapterCount: 0,
      openForeshadowingCount: 0,
      totalForeshadowingCount: 0,
      status: null,
    })
    expect(progress.steps).toHaveLength(7)
    expect(progress.completedSteps).toBe(0)
    expect(progress.steps.every((s) => s.status === "pending")).toBe(true)
  })

  it("完整项目且审校已采纳通过时 7 步均完成", () => {
    const progress = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 18,
      characterCount: 9,
      outlineCount: 3,
      chapterCount: 12,
      openForeshadowingCount: 4,
      totalForeshadowingCount: 7,
      status: makeStatus({
        book_optimization: {
          mode: "serial_threshold_repair",
          perChapter: {
            1: { status: "accepted", after: { overallPassed: true, sixDimMedian: 9.2 } },
            2: { status: "passed", after: { overallPassed: true, sixDimMedian: 9.1 } },
          },
        } as unknown as NovelSessionStatus["book_optimization"],
      }),
    })
    expect(progress.completedSteps).toBe(7)
    expect(progress.passedChapters).toBe(2)
    expect(progress.hasPendingDraft).toBe(false)
    const reviewStep = progress.steps.find((s) => s.id === "review")
    expect(reviewStep?.status).toBe("done")
    expect(reviewStep?.badgeKey).toBe("wb.stepper.badgePassed")
  })

  it("Draft-first / R-04 守卫：存在未采纳 ready 草稿时，正文与审校步绝不标绿完成", () => {
    const progress = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 5,
      characterCount: 4,
      outlineCount: 1,
      chapterCount: 6,
      openForeshadowingCount: 2,
      totalForeshadowingCount: 2,
      status: makeStatus({
        draft: { draft_status: "ready" } as NovelSessionStatus["draft"],
        book_optimization: {
          mode: "legacy_polish",
          perChapter: {
            1: { status: "accepted", after: { overallPassed: true, sixDimMedian: 9.0 } },
            2: { status: "ready", after: { overallPassed: true, sixDimMedian: 9.1 } },
          },
        } as unknown as NovelSessionStatus["book_optimization"],
      }),
    })
    expect(progress.hasPendingDraft).toBe(true)
    expect(progress.pendingDraftChapters).toBe(1)
    const manuscriptStep = progress.steps.find((s) => s.id === "manuscript")
    const reviewStep = progress.steps.find((s) => s.id === "review")
    expect(manuscriptStep?.status).toBe("in_progress")
    expect(manuscriptStep?.tone).toBe("draft")
    expect(reviewStep?.status).toBe("in_progress")
    expect(reviewStep?.tone).toBe("draft")
    expect(reviewStep?.badgeKey).toBe("wb.stepper.badgeDraft")
  })

  it("存在待返修或门控未通过章节时，审校步显示 repair 而非 done", () => {
    const progress = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 3,
      characterCount: 2,
      outlineCount: 1,
      chapterCount: 5,
      openForeshadowingCount: 1,
      totalForeshadowingCount: 1,
      status: makeStatus({
        book_optimization: {
          mode: "serial_threshold_repair",
          perChapter: {
            1: { status: "accepted", after: { overallPassed: true, sixDimMedian: 9.0 } },
            2: { status: "rejected", after: { overallPassed: false, sixDimMedian: 7.4 } },
          },
        } as unknown as NovelSessionStatus["book_optimization"],
      }),
    })
    expect(progress.repairChapters).toBe(1)
    const reviewStep = progress.steps.find((s) => s.id === "review")
    expect(reviewStep?.status).toBe("in_progress")
    expect(reviewStep?.tone).toBe("repair")
    expect(reviewStep?.badgeKey).toBe("wb.stepper.badgeRepair")
  })

  it("队列 pending（未开始）不应误报为草稿待采纳，且 0 人物 + ≥2 实体时关系网络不提前标绿", () => {
    const progress = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 5,
      characterCount: 0,
      relationshipCount: 0,
      outlineCount: 1,
      chapterCount: 3,
      openForeshadowingCount: 0,
      totalForeshadowingCount: 0,
      status: makeStatus({
        book_optimization: {
          mode: "legacy_polish",
          perChapter: {
            1: { status: "pending" },
            2: { status: "pending" },
          },
        } as unknown as NovelSessionStatus["book_optimization"],
      }),
    })
    expect(progress.hasPendingDraft).toBe(false)
    expect(progress.pendingDraftChapters).toBe(0)
    expect(progress.steps.find((s) => s.id === "relations")?.status).toBe("pending")
    expect(progress.steps.find((s) => s.id === "review")?.badgeKey).toBeUndefined()
  })

  it("Agent 主控状态横幅在待返修与无项目态均不误亮绿灯，图谱空项目 KPI 显示 —", () => {
    const repairProgress = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 2,
      characterCount: 2,
      relationshipCount: 1,
      outlineCount: 1,
      chapterCount: 4,
      openForeshadowingCount: 0,
      totalForeshadowingCount: 0,
      status: makeStatus({
        book_optimization: {
          mode: "serial_threshold_repair",
          perChapter: {
            1: { status: "manual_review", after: { overallPassed: false, sixDimMedian: 7.5 } },
          },
        } as unknown as NovelSessionStatus["book_optimization"],
      }),
    })
    const { unmount } = render(
      <WorkbenchAgentModePanel
        progress={repairProgress}
        onOpenView={setActiveView}
        onOpenOptimization={openBookOptimization}
      />,
    )
    expect(screen.getByTestId("workbench-agent-draft-banner").getAttribute("data-agent-status")).toBe("repair")
    unmount()

    const noProjectProgress = deriveWorkbenchCreationProgress({
      hasProject: false,
      loaded: true,
      entityCount: 0,
      characterCount: 0,
      relationshipCount: 0,
      outlineCount: 0,
      chapterCount: 0,
      openForeshadowingCount: 0,
      totalForeshadowingCount: 0,
      status: null,
    })
    render(
      <div>
        <WorkbenchAgentModePanel
          progress={noProjectProgress}
          onOpenView={setActiveView}
          onOpenOptimization={openBookOptimization}
        />
        <WorkbenchCanvasModePanel progress={noProjectProgress} onOpenView={setActiveView} />
      </div>,
    )
    expect(screen.getByTestId("workbench-agent-draft-banner").getAttribute("data-agent-status")).toBe("neutral")
    expect(screen.getByTestId("workbench-canvas-stat-entities").textContent).toContain("—")
  })

  it("非 Tauri 环境下 loadWorkbenchCreationProgress 安全返回未加载初始态", async () => {
    const progress = await loadWorkbenchCreationProgress("/fake/novel-dir")
    expect(progress.hasProject).toBe(true)
    expect(progress.loaded).toBe(false)
    expect(progress.steps).toHaveLength(7)
  })
})

describe("WorkbenchView 三模式切换、创作者工具箱与诚实空态", () => {
  beforeEach(() => {
    mockProject = { name: "测试长篇" }
    mockNovelMode = true
    setActiveView.mockClear()
    openBookOptimization.mockClear()
    navigateWithReturn.mockClear()
    setSelectedSoulTab.mockClear()
  })
  afterEach(() => cleanup())

  it("默认进入引导分步模式，渲染 7 步进度条与创作者工具箱，且支持键盘/点击切换三模式", () => {
    render(<WorkbenchView />)
    expect(screen.getByTestId("workbench-mode-tabs")).toBeTruthy()
    expect(screen.getByTestId("workbench-creation-stepper")).toBeTruthy()
    expect(screen.getByTestId("workbench-craft-toolbox")).toBeTruthy()
    expect(screen.queryByTestId("workbench-canvas-mode")).toBeNull()

    // 键盘右键从 step_by_step 切至 canvas_node
    const stepTab = screen.getByTestId("workbench-mode-step_by_step")
    fireEvent.keyDown(stepTab, { key: "ArrowRight" })
    expect(screen.getByTestId("workbench-canvas-mode")).toBeTruthy()
    expect(screen.queryByTestId("workbench-creation-stepper")).toBeNull()

    // 点击切至 agent_copilot
    fireEvent.click(screen.getByTestId("workbench-mode-agent_copilot"))
    expect(screen.getByTestId("workbench-agent-mode")).toBeTruthy()
    expect(screen.getByTestId("workbench-agent-draft-banner")).toBeTruthy()

    // 点击返回 step_by_step
    fireEvent.click(screen.getByTestId("workbench-mode-step_by_step"))
    expect(screen.getByTestId("workbench-creation-stepper")).toBeTruthy()
  })

  it("7 步进度条与创作者工具箱点击可直达对应视图与角色工作台", () => {
    render(<WorkbenchView />)
    fireEvent.click(screen.getByTestId("workbench-step-world"))
    expect(setActiveView).toHaveBeenCalledWith("worldLibrary")

    fireEvent.click(screen.getByTestId("workbench-step-characters"))
    expect(navigateWithReturn).toHaveBeenCalledWith("soul", { soulTab: "workstation" })

    fireEvent.click(screen.getByTestId("workbench-step-outline"))
    expect(setActiveView).toHaveBeenCalledWith("sources")

    fireEvent.click(screen.getByTestId("workbench-craft-foreshadowingMap"))
    expect(setActiveView).toHaveBeenCalledWith("foreshadowingMap")

    fireEvent.click(screen.getByTestId("workbench-craft-styleEngine"))
    expect(setActiveView).toHaveBeenCalledWith("styleEngine")
  })

  it("图谱分镜模式与 Agent 主控模式卡片点击正确触发视图切换与整书优化模式", () => {
    render(<WorkbenchView />)

    fireEvent.click(screen.getByTestId("workbench-mode-canvas_node"))
    fireEvent.click(screen.getByTestId("workbench-canvas-card-graph"))
    expect(setActiveView).toHaveBeenCalledWith("graph")
    fireEvent.click(screen.getByTestId("workbench-canvas-card-reviewCenter"))
    expect(setActiveView).toHaveBeenCalledWith("reviewCenter")

    fireEvent.click(screen.getByTestId("workbench-mode-agent_copilot"))
    fireEvent.click(screen.getByTestId("workbench-agent-card-legacyPolish"))
    expect(openBookOptimization).toHaveBeenCalledWith("legacy_polish")
    fireEvent.click(screen.getByTestId("workbench-agent-card-serialRepair"))
    expect(openBookOptimization).toHaveBeenCalledWith("serial_threshold_repair")
    fireEvent.click(screen.getByTestId("workbench-agent-card-antigravityAcp"))
    expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")
  })

  it("无项目时渲染诚实空态引导（无错位编辑按钮），三条入口均可用", () => {
    mockProject = null
    render(<WorkbenchView />)
    expect(screen.getByTestId("workbench-no-project-hero")).toBeTruthy()
    expect(screen.queryByTestId("workbench-creation-stepper")).toBeNull()

    fireEvent.click(screen.getByTestId("workbench-empty-director"))
    expect(setActiveView).toHaveBeenCalledWith("director")
    fireEvent.click(screen.getByTestId("workbench-empty-bookshelf"))
    expect(setActiveView).toHaveBeenCalledWith("bookshelf")
    fireEvent.click(screen.getByTestId("workbench-empty-dismantle"))
    expect(setActiveView).toHaveBeenCalledWith("bookAnalysis")
  })

  it("SSR 静态渲染安全：全部新增工作室组件在无 window 状态下可正常渲染", () => {
    const progress = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 4,
      characterCount: 3,
      outlineCount: 2,
      chapterCount: 5,
      openForeshadowingCount: 2,
      totalForeshadowingCount: 3,
      status: null,
    })
    const noop = () => {}
    const html = renderToStaticMarkup(
      <div>
        <WorkbenchModeTabs mode="step_by_step" onChange={noop} />
        <WorkbenchNoProjectHero onOpenView={noop} />
        <WorkbenchCreationStepper progress={progress} onOpenView={noop} onOpenWorkstation={noop} />
        <WorkbenchCraftToolbox progress={progress} onOpenView={noop} onOpenWorkstation={noop} />
        <WorkbenchCanvasModePanel progress={progress} onOpenView={noop} />
        <WorkbenchAgentModePanel progress={progress} onOpenView={noop} onOpenOptimization={noop} />
      </div>,
    )
    expect(html).toContain("workbench-mode-tabs")
    expect(html).toContain("workbench-creation-stepper")
    expect(html).toContain("workbench-craft-toolbox")
    expect(html).toContain("workbench-canvas-mode")
    expect(html).toContain("workbench-agent-mode")
  })
})
