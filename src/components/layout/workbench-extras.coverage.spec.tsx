// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { FileNode } from "@/types/wiki"
import type { NovelSessionStatus } from "@/lib/novel/control-plane"
import type { RunEvent } from "@/lib/novel/pipeline"
import type { WorkbenchStatusProjection } from "./workbench-status-projection"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  canRenderCanvasCharts: vi.fn(() => false),
  listDirectory: vi.fn<(dir: string) => Promise<FileNode[]>>(async () => []),
  readFile: vi.fn<(path: string) => Promise<string>>(async () => ""),
  loadNovelSessionStatus: vi.fn<(projectPath: string) => Promise<NovelSessionStatus | null>>(async () => null),
  loadRunEventLedgerStore: vi.fn<() => Promise<{ events: RunEvent[] } | null>>(async () => ({ events: [] })),
  loadCharacterStates: vi.fn<() => Promise<{ characters: Array<{ name: string; relationships?: Record<string, string> | null }> } | null>>(
    async () => ({ characters: [] }),
  ),
  loadForeshadowingTracker: vi.fn<() => Promise<{ items: Array<{ id: string; status: string }> } | null>>(
    async () => ({ items: [] }),
  ),
  warn: vi.fn(),
  lastChartOnSelectIndex: null as ((idx: number) => void) | null,
}))

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, unknown>) =>
        params ? `${key}:${JSON.stringify(params)}` : key,
    }),
  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return { ...actual, isTauri: mocks.isTauri }
})

vi.mock("@/lib/visual-theme-palette", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/visual-theme-palette")>()
  return {
    ...actual,
    canRenderCanvasCharts: () => mocks.canRenderCanvasCharts(),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (dir: string) => mocks.listDirectory(dir),
    readFile: (path: string) => mocks.readFile(path),
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: (projectPath: string) => mocks.loadNovelSessionStatus(projectPath),
  }
})

vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    loadRunEventLedgerStore: () => mocks.loadRunEventLedgerStore(),
  }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadCharacterStates: () => mocks.loadCharacterStates(),
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: () => mocks.loadForeshadowingTracker(),
    getActiveForeshadowings: (store: { items?: Array<{ status?: string }> }) =>
      (store.items ?? []).filter((item) => item.status === "open"),
  }
})

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mocks.warn(...args),
    },
  }
})

vi.mock("./workbench-rhythm-echarts", () => ({
  default: ({
    points,
    onSelectIndex,
  }: {
    points: Array<{ chapterLabel: string }>
    onSelectIndex?: (idx: number) => void
  }) => {
    mocks.lastChartOnSelectIndex = onSelectIndex ?? null
    return (
      <div data-testid="mock-rhythm-echarts">
        <span>{points.length}</span>
        <button type="button" data-testid="mock-echarts-select-0" onClick={() => onSelectIndex?.(0)}>
          select-0
        </button>
        <button type="button" data-testid="mock-echarts-select-oob" onClick={() => onSelectIndex?.(999)}>
          select-oob
        </button>
      </div>
    )
  },
}))

import {
  createInitialWorkbenchCreationProgress,
  deriveWorkbenchCreationProgress,
  loadWorkbenchCreationProgress,
} from "./workbench-creation-stepper"
import {
  WorkbenchNextSteps,
  WorkbenchRecentViews,
  WorkbenchStagePortal,
} from "./workbench-widgets"
import {
  WorkbenchAgentModePanel,
  WorkbenchCanvasModePanel,
  WorkbenchCraftToolbox,
  WorkbenchCreationStepper,
  WorkbenchModeTabs,
  WorkbenchNoProjectHero,
} from "./workbench-mode-studio"
import {
  WorkbenchRhythmPanel,
  deriveWorkbenchRhythmData,
  getCachedWorkbenchRhythmSnapshot,
  loadWorkbenchRhythmData,
  resetWorkbenchRhythmCache,
  type WorkbenchRhythmData,
} from "./workbench-rhythm-panel"

setupDomGlobals()

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeFileNode(name: string, path: string, mtimeMs?: number): FileNode {
  return { name, path, is_dir: false, mtime_ms: mtimeMs }
}

function makeStatus(partial: Record<string, unknown>): NovelSessionStatus {
  return {
    schema_version: 1,
    session_id: "s1",
    updated_at: "2026-12-10T10:00:00Z",
    status: "running",
    ...partial,
  } as unknown as NovelSessionStatus
}

function makeEvent(ts: string, idx: number): RunEvent {
  return {
    id: `ev-${idx}`,
    ts,
    kind: "chapter.written",
    runId: "run-1",
  } as unknown as RunEvent
}

describe("workbench-creation-stepper coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(true)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadCharacterStates.mockResolvedValue({ characters: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
  })

  it("derives all 7 step statuses and tones across empty, partial, pending-draft, repair, and passed states", () => {
    // 1. No project
    const noProj = createInitialWorkbenchCreationProgress(false)
    expect(noProj.completedSteps).toBe(0)
    expect(noProj.totalSteps).toBe(7)
    expect(noProj.steps.every((s) => s.status === "pending")).toBe(true)

    // 2. Empty project (premise in_progress, rest pending)
    const emptyProj = createInitialWorkbenchCreationProgress(true, true)
    expect(emptyProj.steps[0]?.status).toBe("in_progress")
    expect(emptyProj.steps[1]?.status).toBe("pending")

    // 3. Chapters exist without entities/characters/outlines -> world/characters/outline/review in_progress
    const chaptersOnly = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 0,
      characterCount: 0,
      outlineCount: 0,
      chapterCount: 3,
      openForeshadowingCount: 0,
      totalForeshadowingCount: 0,
      status: null,
    })
    expect(chaptersOnly.steps.find((s) => s.id === "world")?.status).toBe("in_progress")
    expect(chaptersOnly.steps.find((s) => s.id === "characters")?.status).toBe("in_progress")
    expect(chaptersOnly.steps.find((s) => s.id === "outline")?.status).toBe("in_progress")
    expect(chaptersOnly.steps.find((s) => s.id === "manuscript")?.status).toBe("done")
    expect(chaptersOnly.steps.find((s) => s.id === "review")).toMatchObject({
      status: "in_progress",
      tone: "default",
      count: 0,
    })

    // 4. Outline exists without entities + partial relations (1 char + 1 entity) + draft pending with 0 perChapter count
    const draftZeroChapters = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 1,
      characterCount: 1,
      relationshipCount: 0,
      outlineCount: 1,
      chapterCount: 0,
      openForeshadowingCount: 1,
      totalForeshadowingCount: 2,
      status: makeStatus({ draft: { draft_status: "pending" } }),
    })
    expect(draftZeroChapters.steps.find((s) => s.id === "relations")).toMatchObject({
      status: "in_progress",
      count: 2,
    })
    expect(draftZeroChapters.steps.find((s) => s.id === "manuscript")).toMatchObject({
      status: "in_progress",
      tone: "draft",
      badgeKey: "wb.stepper.badgeDraft",
    })
    expect(draftZeroChapters.steps.find((s) => s.id === "review")).toMatchObject({
      status: "in_progress",
      tone: "draft",
      count: null,
    })

    // 5. Pending draft with pendingDraftChapters > 0 & chapterCount > 0 & rich relations via char>=2 && entity>=1
    const draftChapters = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 2,
      characterCount: 2,
      outlineCount: 1,
      chapterCount: 4,
      openForeshadowingCount: 0,
      totalForeshadowingCount: 0,
      status: makeStatus({
        book_optimization: {
          phase: "paused",
          queue: [1],
          perChapter: {
            1: { status: "ready", after: { overallPassed: true, sixDimMedian: 8.8 } },
          },
        },
      }),
    })
    expect(draftChapters.steps.find((s) => s.id === "relations")).toMatchObject({
      status: "done",
      tone: "pass",
      count: 4,
    })
    expect(draftChapters.steps.find((s) => s.id === "review")).toMatchObject({
      status: "in_progress",
      tone: "draft",
      count: 1,
    })

    // 6. Repair chapters
    const repairState = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 0,
      characterCount: 2,
      relationshipCount: 3,
      outlineCount: 1,
      chapterCount: 2,
      openForeshadowingCount: 0,
      totalForeshadowingCount: 0,
      status: makeStatus({
        book_optimization: {
          phase: "completed",
          queue: [1],
          perChapter: {
            1: { status: "failed", after: { overallPassed: false, sixDimMedian: 6.2 } },
          },
        },
      }),
    })
    expect(repairState.steps.find((s) => s.id === "world")?.status).toBe("in_progress")
    expect(repairState.steps.find((s) => s.id === "relations")).toMatchObject({
      status: "done",
      count: 3,
    })
    expect(repairState.steps.find((s) => s.id === "review")).toMatchObject({
      status: "in_progress",
      tone: "repair",
      badgeKey: "wb.stepper.badgeRepair",
      count: 1,
    })

    // 7. All passed
    const passedState = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 3,
      characterCount: 3,
      relationshipCount: 4,
      outlineCount: 2,
      chapterCount: 5,
      openForeshadowingCount: 2,
      totalForeshadowingCount: 5,
      status: makeStatus({
        book_optimization: {
          phase: "completed",
          queue: [1, 2],
          perChapter: {
            1: { status: "accepted", after: { overallPassed: true, sixDimMedian: 9.2 } },
            2: { status: "accepted", after: { overallPassed: true, sixDimMedian: 9.0 } },
          },
        },
      }),
    })
    expect(passedState.completedSteps).toBe(7)
    expect(passedState.steps.find((s) => s.id === "review")).toMatchObject({
      status: "done",
      tone: "pass",
      badgeKey: "wb.stepper.badgePassed",
      count: 2,
    })
  })

  it("loads progress from filesystem, supports preloaded values, and recovers from all load errors", async () => {
    // Empty path or non-Tauri returns initial unloaded state
    expect((await loadWorkbenchCreationProgress("")).hasProject).toBe(false)
    mocks.isTauri.mockReturnValueOnce(false)
    const webRes = await loadWorkbenchCreationProgress("/book")
    expect(webRes.hasProject).toBe(true)
    expect(webRes.loaded).toBe(false)

    // Happy path without preloaded
    mocks.listDirectory.mockImplementation(async (dir) => {
      if (dir.endsWith("/wiki/chapters")) return [makeFileNode("ch01.md", `${dir}/ch01.md`)]
      if (dir.endsWith("/wiki/entities")) return [makeFileNode("hero.md", `${dir}/hero.md`)]
      if (dir.endsWith("/wiki/outlines")) return [makeFileNode("vol1.md", `${dir}/vol1.md`)]
      return []
    })
    mocks.loadCharacterStates.mockResolvedValueOnce({
      characters: [
        { name: "林青玄", relationships: { 苏清月: "师姐", 沈墨: "宿敌" } },
        { name: "无关系角色", relationships: null },
      ],
    })
    mocks.loadForeshadowingTracker.mockResolvedValueOnce({
      items: [
        { id: "f1", status: "open" },
        { id: "f2", status: "resolved" },
      ],
    })
    mocks.loadNovelSessionStatus.mockResolvedValueOnce(
      makeStatus({
        book_optimization: {
          phase: "completed",
          queue: [1],
          perChapter: { 1: { status: "accepted", after: { overallPassed: true, sixDimMedian: 9.1 } } },
        },
      }),
    )

    const loaded = await loadWorkbenchCreationProgress("/book")
    expect(loaded).toMatchObject({
      loaded: true,
      chapterCount: 1,
      entityCount: 1,
      outlineCount: 1,
      characterCount: 2,
      relationshipCount: 2,
      openForeshadowingCount: 1,
      totalForeshadowingCount: 2,
      passedChapters: 1,
    })

    // All direct calls rejecting
    mocks.listDirectory.mockRejectedValue(new Error("fs fail"))
    mocks.loadCharacterStates.mockRejectedValueOnce(new Error("char fail"))
    mocks.loadForeshadowingTracker.mockRejectedValueOnce(new Error("foreshadow fail"))
    mocks.loadNovelSessionStatus.mockRejectedValueOnce(new Error("status fail"))

    const failedDirect = await loadWorkbenchCreationProgress("/book")
    expect(failedDirect.loaded).toBe(true)
    expect(failedDirect.chapterCount).toBe(0)
    expect(failedDirect.characterCount).toBe(0)
    expect(mocks.warn).toHaveBeenCalledWith("[workbench-stepper]", "listDirectory chapters failed", { error: "fs fail" })
    expect(mocks.warn).toHaveBeenCalledWith("[workbench-stepper]", "listDirectory entities failed", { error: "fs fail" })
    expect(mocks.warn).toHaveBeenCalledWith("[workbench-stepper]", "listDirectory outlines failed", { error: "fs fail" })
    expect(mocks.warn).toHaveBeenCalledWith("[workbench-stepper]", "loadCharacterStates failed", { error: "char fail" })
    expect(mocks.warn).toHaveBeenCalledWith("[workbench-stepper]", "loadForeshadowingTracker failed", { error: "foreshadow fail" })
    expect(mocks.warn).toHaveBeenCalledWith("[workbench-stepper]", "loadNovelSessionStatus failed", { error: "status fail" })

    // Preloaded promises failing + null stores
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadCharacterStates.mockResolvedValueOnce(null)
    mocks.loadForeshadowingTracker.mockResolvedValueOnce(null)
    const failedPreloaded = await loadWorkbenchCreationProgress("/book", {
      chapterEntries: Promise.reject(new Error("pre ch err")),
      status: Promise.reject(new Error("pre st err")),
    })
    expect(failedPreloaded.loaded).toBe(true)
    expect(mocks.warn).toHaveBeenCalledWith("[workbench-stepper]", "preloaded chapterEntries failed", { error: "pre ch err" })
    expect(mocks.warn).toHaveBeenCalledWith("[workbench-stepper]", "preloaded status failed", { error: "pre st err" })
  })
})

describe("workbench-widgets coverage", () => {
  afterEach(() => {
    cleanup()
  })

  it("renders WorkbenchStagePortal across no_project, new_book, imported_book, and active_serial stages", () => {
    const onOpenView = vi.fn()
    const onOpenWorkstation = vi.fn()
    const onOpenOptimization = vi.fn()

    const baseProjection: WorkbenchStatusProjection = {
      stage: "no_project",
      chapterCount: 0,
      hasPendingDraft: false,
      pendingDraftStatus: null,
      latestChapterNumber: null,
      hasOptimizationBaseline: false,
      loaded: true,
    }

    const { container, rerender } = render(
      <WorkbenchStagePortal
        projection={baseProjection}
        onOpenView={onOpenView}
        onOpenWorkstation={onOpenWorkstation}
        onOpenOptimization={onOpenOptimization}
      />,
    )
    expect(container.firstChild).toBeNull()

    // new_book
    rerender(
      <WorkbenchStagePortal
        projection={{ ...baseProjection, stage: "new_book" }}
        onOpenView={onOpenView}
        onOpenWorkstation={onOpenWorkstation}
        onOpenOptimization={onOpenOptimization}
      />,
    )
    fireEvent.click(screen.getByTestId("workbench-newbook-director"))
    fireEvent.click(screen.getByTestId("workbench-newbook-worldLibrary"))
    fireEvent.click(screen.getByTestId("workbench-newbook-wiki"))
    expect(onOpenView.mock.calls.map(([v]) => v)).toEqual(["director", "worldLibrary", "wiki"])

    // imported_book
    onOpenView.mockClear()
    rerender(
      <WorkbenchStagePortal
        projection={{ ...baseProjection, stage: "imported_book", chapterCount: 12 }}
        onOpenView={onOpenView}
        onOpenWorkstation={onOpenWorkstation}
        onOpenOptimization={onOpenOptimization}
      />,
    )
    fireEvent.click(screen.getByTestId("workbench-legacy-polish-cta"))
    fireEvent.click(screen.getByTestId("workbench-imported-world-cta"))
    fireEvent.click(screen.getByTestId("workbench-imported-characters-cta"))
    expect(onOpenOptimization).toHaveBeenCalledWith("legacy_polish")
    expect(onOpenView).toHaveBeenCalledWith("worldLibrary")
    expect(onOpenWorkstation).toHaveBeenCalledTimes(1)

    // active_serial with pending draft & latestChapterNumber
    onOpenView.mockClear()
    onOpenOptimization.mockClear()
    rerender(
      <WorkbenchStagePortal
        projection={{
          stage: "active_serial",
          chapterCount: 20,
          hasPendingDraft: true,
          pendingDraftStatus: "ready",
          latestChapterNumber: 20,
          hasOptimizationBaseline: false,
          loaded: true,
        }}
        onOpenView={onOpenView}
        onOpenWorkstation={onOpenWorkstation}
        onOpenOptimization={onOpenOptimization}
      />,
    )
    expect(screen.getByText(/serialPendingDraft/)).toBeInTheDocument()
    expect(screen.getByText(/serialContinueChapterCta/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workbench-serial-continue-cta"))
    fireEvent.click(screen.getByTestId("workbench-serial-repair-cta"))
    fireEvent.click(screen.getByRole("button", { name: "wb.stage.serialWorldCta" }))
    fireEvent.click(screen.getByRole("button", { name: "wb.stage.serialWorkstationCta" }))
    expect(onOpenView.mock.calls.map(([v]) => v)).toEqual(["wiki", "worldLibrary"])
    expect(onOpenOptimization).toHaveBeenCalledWith("serial_threshold_repair")
    expect(onOpenWorkstation).toHaveBeenCalledTimes(2)

    // active_serial without pending draft and without latestChapterNumber
    rerender(
      <WorkbenchStagePortal
        projection={{
          stage: "active_serial",
          chapterCount: 5,
          hasPendingDraft: false,
          pendingDraftStatus: null,
          latestChapterNumber: null,
          hasOptimizationBaseline: false,
          loaded: true,
        }}
        onOpenView={onOpenView}
        onOpenWorkstation={onOpenWorkstation}
        onOpenOptimization={onOpenOptimization}
      />,
    )
    expect(screen.queryByText(/serialPendingDraft/)).not.toBeInTheDocument()
    expect(screen.getByText("wb.stage.serialContinueCta")).toBeInTheDocument()
  })

  it("renders WorkbenchNextSteps and WorkbenchRecentViews", () => {
    const onOpen = vi.fn()
    const { rerender } = render(<WorkbenchNextSteps hasProject={false} onOpen={onOpen} />)
    const buttonsNoProject = screen.getByTestId("workbench-next-steps").querySelectorAll("button")
    expect(buttonsNoProject.length).toBeGreaterThan(0)
    buttonsNoProject.forEach((btn) => fireEvent.click(btn))
    expect(onOpen).toHaveBeenCalledTimes(buttonsNoProject.length)

    onOpen.mockClear()
    rerender(<WorkbenchNextSteps hasProject={true} onOpen={onOpen} />)
    const buttonsWithProject = screen.getByTestId("workbench-next-steps").querySelectorAll("button")
    fireEvent.click(buttonsWithProject[0]!)
    expect(onOpen).toHaveBeenCalledTimes(1)

    // WorkbenchRecentViews: empty returns null
    const recentRender = render(<WorkbenchRecentViews views={[]} onOpen={onOpen} />)
    expect(recentRender.container.firstChild).toBeNull()

    // Valid recent views
    onOpen.mockClear()
    recentRender.rerender(<WorkbenchRecentViews views={["wiki", "director"]} onOpen={onOpen} />)
    fireEvent.click(recentRender.getByTestId("workbench-recent").querySelector('[data-recent-view="wiki"]')!)
    fireEvent.click(recentRender.getByTestId("workbench-recent").querySelector('[data-recent-view="director"]')!)
    expect(onOpen.mock.calls.map(([v]) => v)).toEqual(["wiki", "director"])
  })
})

describe("workbench-mode-studio coverage", () => {
  afterEach(() => {
    cleanup()
  })

  it("handles WorkbenchModeTabs clicks and full keyboard navigation (ArrowRight/ArrowLeft/Home/End/other)", () => {
    const onChange = vi.fn()
    render(<WorkbenchModeTabs mode="step_by_step" onChange={onChange} />)

    const stepTab = screen.getByTestId("workbench-mode-step_by_step")
    const canvasTab = screen.getByTestId("workbench-mode-canvas_node")
    const agentTab = screen.getByTestId("workbench-mode-agent_copilot")

    fireEvent.click(canvasTab)
    expect(onChange).toHaveBeenCalledWith("canvas_node")

    fireEvent.keyDown(stepTab, { key: "ArrowRight" })
    expect(onChange).toHaveBeenLastCalledWith("canvas_node")

    fireEvent.keyDown(stepTab, { key: "ArrowLeft" })
    expect(onChange).toHaveBeenLastCalledWith("agent_copilot")

    fireEvent.keyDown(agentTab, { key: "Home" })
    expect(onChange).toHaveBeenLastCalledWith("step_by_step")

    fireEvent.keyDown(stepTab, { key: "End" })
    expect(onChange).toHaveBeenLastCalledWith("agent_copilot")

    onChange.mockClear()
    fireEvent.keyDown(stepTab, { key: "Enter" })
    expect(onChange).not.toHaveBeenCalled()
  })

  it("handles WorkbenchNoProjectHero, WorkbenchCreationStepper, and WorkbenchCraftToolbox interactions", () => {
    const onOpenView = vi.fn()
    const onOpenWorkstation = vi.fn()

    render(<WorkbenchNoProjectHero onOpenView={onOpenView} />)
    fireEvent.click(screen.getByTestId("workbench-empty-director"))
    fireEvent.click(screen.getByTestId("workbench-empty-bookshelf"))
    fireEvent.click(screen.getByTestId("workbench-empty-dismantle"))
    expect(onOpenView.mock.calls.map(([v]) => v)).toEqual(["director", "bookshelf", "bookAnalysis"])

    cleanup()
    onOpenView.mockClear()

    // Render stepper covering all visual variants: done, draft, repair, in_progress, pending
    const mixedProgress = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 2,
      characterCount: 1,
      outlineCount: 0,
      chapterCount: 3,
      openForeshadowingCount: 2,
      totalForeshadowingCount: 3,
      status: makeStatus({
        book_optimization: {
          phase: "paused",
          queue: [1],
          perChapter: {
            1: { status: "ready", after: { overallPassed: true, sixDimMedian: 8.5 } },
          },
        },
      }),
    })

    const { rerender } = render(
      <WorkbenchCreationStepper
        progress={mixedProgress}
        onOpenView={onOpenView}
        onOpenWorkstation={onOpenWorkstation}
      />,
    )
    fireEvent.click(screen.getByTestId("workbench-step-premise"))
    fireEvent.click(screen.getByTestId("workbench-step-characters"))
    expect(onOpenView).toHaveBeenCalledWith("director")
    expect(onOpenWorkstation).toHaveBeenCalledTimes(1)

    // Rerender with repair tone and loaded=false to cover repair badge classes and unloaded count branch
    const repairProgress = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: false,
      entityCount: 0,
      characterCount: 0,
      outlineCount: 0,
      chapterCount: 1,
      openForeshadowingCount: 0,
      totalForeshadowingCount: 0,
      status: makeStatus({
        book_optimization: {
          phase: "completed",
          queue: [1],
          perChapter: { 1: { status: "failed" } },
        },
      }),
    })
    rerender(
      <WorkbenchCreationStepper
        progress={repairProgress}
        onOpenView={onOpenView}
        onOpenWorkstation={onOpenWorkstation}
      />,
    )
    expect(screen.getByTestId("workbench-step-review")).toHaveAttribute("data-step-status", "in_progress")

    cleanup()
    onOpenView.mockClear()
    onOpenWorkstation.mockClear()

    // WorkbenchCraftToolbox with counts > 0 and click every tool button
    const toolboxRender = render(
      <WorkbenchCraftToolbox
        progress={mixedProgress}
        onOpenView={onOpenView}
        onOpenWorkstation={onOpenWorkstation}
      />,
    )
    const toolIds = [
      "foreshadowingMap",
      "storylineStudio",
      "storyChronicle",
      "characterStudio",
      "stateLedger",
      "sceneBeats",
      "canonEditor",
      "reviewCenter",
      "revisionImpact",
      "followUpCenter",
      "styleEngine",
      "bookAnalysis",
      "knowledgeLibrary",
      "storySimulation",
    ]
    for (const id of toolIds) {
      fireEvent.click(screen.getByTestId(`workbench-craft-${id}`))
    }
    expect(onOpenWorkstation).toHaveBeenCalledTimes(1)
    expect(onOpenView).toHaveBeenCalledTimes(toolIds.length - 1)

    // Rerender toolbox with 0 counts so count badges hide
    toolboxRender.rerender(
      <WorkbenchCraftToolbox
        progress={createInitialWorkbenchCreationProgress(false)}
        onOpenView={onOpenView}
        onOpenWorkstation={onOpenWorkstation}
      />,
    )
  })

  it("handles WorkbenchCanvasModePanel and WorkbenchAgentModePanel across all banner & count states", () => {
    const onOpenView = vi.fn()
    const onOpenOptimization = vi.fn()

    // Canvas mode: unloaded (em-dash) -> loaded (live counts)
    const unloaded = createInitialWorkbenchCreationProgress(true, false)
    const loaded = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 4,
      characterCount: 3,
      outlineCount: 2,
      chapterCount: 5,
      openForeshadowingCount: 2,
      totalForeshadowingCount: 4,
      status: null,
    })

    const canvas = render(<WorkbenchCanvasModePanel progress={unloaded} onOpenView={onOpenView} />)
    expect(screen.getByTestId("workbench-canvas-stat-entities")).toHaveTextContent("—")

    canvas.rerender(<WorkbenchCanvasModePanel progress={loaded} onOpenView={onOpenView} />)
    expect(screen.getByTestId("workbench-canvas-stat-entities")).toHaveTextContent("4")

    const canvasCardIds = [
      "graph",
      "worldLibrary",
      "sceneBeats",
      "stateLedger",
      "reviewCenter",
      "statusDashboard",
      "revisionImpact",
      "storylineStudio",
      "storyChronicle",
    ]
    for (const id of canvasCardIds) {
      fireEvent.click(screen.getByTestId(`workbench-canvas-card-${id}`))
    }
    expect(onOpenView).toHaveBeenCalledTimes(canvasCardIds.length)

    cleanup()
    onOpenView.mockClear()

    // Agent mode: draft banner (explicit status & null fallback), repair banner, noProject, loading, clean
    const draftProgress = {
      ...loaded,
      hasPendingDraft: true,
      pendingDraftStatus: null,
    }
    const agent = render(
      <WorkbenchAgentModePanel
        progress={draftProgress}
        onOpenView={onOpenView}
        onOpenOptimization={onOpenOptimization}
      />,
    )
    expect(screen.getByTestId("workbench-agent-draft-banner")).toHaveAttribute("data-agent-status", "draft")
    expect(screen.getByTestId("workbench-agent-draft-banner")).toHaveTextContent('"status":"ready"')

    agent.rerender(
      <WorkbenchAgentModePanel
        progress={{ ...loaded, repairChapters: 2 }}
        onOpenView={onOpenView}
        onOpenOptimization={onOpenOptimization}
      />,
    )
    expect(screen.getByTestId("workbench-agent-draft-banner")).toHaveAttribute("data-agent-status", "repair")

    agent.rerender(
      <WorkbenchAgentModePanel
        progress={createInitialWorkbenchCreationProgress(false, false)}
        onOpenView={onOpenView}
        onOpenOptimization={onOpenOptimization}
      />,
    )
    expect(screen.getByTestId("workbench-agent-draft-banner")).toHaveAttribute("data-agent-status", "neutral")
    expect(screen.getByTestId("workbench-agent-draft-banner")).toHaveTextContent("wb.agentMode.noProjectNotice")

    agent.rerender(
      <WorkbenchAgentModePanel
        progress={createInitialWorkbenchCreationProgress(true, false)}
        onOpenView={onOpenView}
        onOpenOptimization={onOpenOptimization}
      />,
    )
    expect(screen.getByTestId("workbench-agent-draft-banner")).toHaveTextContent("wb.agentMode.loadingNotice")

    agent.rerender(
      <WorkbenchAgentModePanel
        progress={loaded}
        onOpenView={onOpenView}
        onOpenOptimization={onOpenOptimization}
      />,
    )
    expect(screen.getByTestId("workbench-agent-draft-banner")).toHaveAttribute("data-agent-status", "clean")

    // Click all 6 agent cards
    fireEvent.click(screen.getByTestId("workbench-agent-card-mainControl"))
    fireEvent.click(screen.getByTestId("workbench-agent-card-director"))
    fireEvent.click(screen.getByTestId("workbench-agent-card-legacyPolish"))
    fireEvent.click(screen.getByTestId("workbench-agent-card-serialRepair"))
    fireEvent.click(screen.getByTestId("workbench-agent-card-creativeHub"))
    fireEvent.click(screen.getByTestId("workbench-agent-card-antigravityAcp"))
    expect(onOpenView.mock.calls.map(([v]) => v)).toEqual([
      "mainControl",
      "director",
      "creativeHub",
      "antigravityAcp",
    ])
    expect(onOpenOptimization.mock.calls.map(([m]) => m)).toEqual([
      "legacy_polish",
      "serial_threshold_repair",
    ])
  })
})

describe("workbench-rhythm-panel coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetWorkbenchRhythmCache()
    mocks.isTauri.mockReturnValue(true)
    mocks.canRenderCanvasCharts.mockReturnValue(false)
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.loadRunEventLedgerStore.mockResolvedValue({ events: [] })
  })

  afterEach(() => {
    cleanup()
    resetWorkbenchRhythmCache()
  })

  it("derives rhythm data covering all word intensity buckets, gate states, and 28-day activity levels", () => {
    const data = deriveWorkbenchRhythmData({
      chapters: [
        { filePath: "/b/wiki/chapters/index.md", fileName: "index.md", content: "ignored" },
        { filePath: "/b/wiki/chapters/ch01.md", fileName: "ch01.md", content: "" }, // intensity 0, filename title
        { filePath: "/b/wiki/chapters/ch02.md", fileName: "ch02.md", content: "# 第二章\n" + "字".repeat(400) }, // intensity 1
        { filePath: "/b/wiki/chapters/ch03.md", fileName: "ch03.md", content: "# 第三章\n" + "字".repeat(900) }, // intensity 2
        { filePath: "/b/wiki/chapters/ch04.md", fileName: "ch04.md", content: "# 第四章\n" + "字".repeat(1300) }, // intensity 3
        { filePath: "/b/wiki/chapters/ch05.md", fileName: "ch05.md", content: "# 第五章\n" + "字".repeat(2200) }, // intensity 4
        { filePath: "/b/wiki/chapters/prologue.md", fileName: "prologue.md", content: "无序数正文", words: 600, title: "序章" },
      ],
      status: makeStatus({
        current_task: { chapter_number: 4 },
        draft: { draft_status: "accepted" },
        book_optimization: {
          phase: "paused",
          queue: [1, 2, 3],
          perChapter: {
            1: { status: "accepted", after: { overallPassed: true, sixDimMedian: 9.2 } },
            2: { status: "failed", after: { overallPassed: false, sixDimMedian: 6.4 } },
            3: { status: "ready", after: { overallPassed: true, sixDimMedian: 8.1 } },
          },
        },
      }),
      ledgerEvents: [
        makeEvent("invalid-ts", 0),
        makeEvent("2026-99-99T00:00:00Z", 1),
        makeEvent("2026-12-01T10:00:00Z", 2), // count 1 (ratio 0.25 -> level 1)
        makeEvent("2026-12-02T10:00:00Z", 3),
        makeEvent("2026-12-02T11:00:00Z", 4), // count 2 (ratio 0.5 -> level 2)
        makeEvent("2026-12-03T10:00:00Z", 5),
        makeEvent("2026-12-03T11:00:00Z", 6),
        makeEvent("2026-12-03T12:00:00Z", 7), // count 3 (ratio 0.75 -> level 3)
        makeEvent("2026-12-04T10:00:00Z", 8),
        makeEvent("2026-12-04T11:00:00Z", 9),
        makeEvent("2026-12-04T12:00:00Z", 10),
        makeEvent("2026-12-04T13:00:00Z", 11), // count 4 (ratio 1.0 -> level 4)
      ],
      anchorDateIso: "2026-12-10",
      totalBookChapters: 80,
    })

    expect(data.totalChapters).toBe(6)
    expect(data.totalBookChapters).toBe(80)
    expect(data.passedChapters).toBe(2) // ch1 (opt accepted) + ch4 (active accepted)
    expect(data.repairChapters).toBe(1) // ch2
    expect(data.latestScore).toBe(8.1)
    expect(data.chapters.map((c) => c.intensity)).toEqual([0, 1, 2, 3, 4, 1])
    expect(data.chapters[0]?.title).toBe("ch01")
    expect(data.hasDailyActivity).toBe(true)
    expect(data.activeDaysCount).toBe(4)
    expect(data.totalEventsIn28Days).toBe(10)
    const levels = new Set(data.dailyActivity.map((c) => c.level))
    expect(levels).toEqual(new Set([0, 1, 2, 3, 4]))

    // Also test activeChapter draft_status = "pending" and no anchorDateIso
    const draftData = deriveWorkbenchRhythmData({
      chapters: [{ filePath: "/b/wiki/chapters/ch01.md", fileName: "ch01.md", content: "正文" }],
      status: makeStatus({ current_task: { chapter_number: 1 }, draft: { draft_status: "pending" } }),
      ledgerEvents: [makeEvent("2026-12-05T10:00:00Z", 1)],
    })
    expect(draftData.chapters[0]?.gateState).toBe("draft")
    expect(draftData.hasDailyActivity).toBe(true)
  })

  it("loads rhythm data with caching, error fallbacks, partial read failures, >60 chapter sampling, and project reset", async () => {
    expect(getCachedWorkbenchRhythmSnapshot("", 1)).toBeUndefined()
    expect(await loadWorkbenchRhythmData("")).toBeNull()

    mocks.isTauri.mockReturnValueOnce(false)
    expect(await loadWorkbenchRhythmData("/books/web")).toBeNull()

    // Direct dependency failures are caught gracefully
    mocks.listDirectory.mockRejectedValueOnce(new Error("dir err"))
    mocks.loadNovelSessionStatus.mockRejectedValueOnce(new Error("status err"))
    mocks.loadRunEventLedgerStore.mockRejectedValueOnce(new Error("ledger err"))
    const recovered = await loadWorkbenchRhythmData("/books/err", { dataVersion: 1 })
    expect(recovered?.totalChapters).toBe(0)
    expect(getCachedWorkbenchRhythmSnapshot("/books/err", 1)).toEqual(recovered)

    // Snapshot cache hit returns cached object without calling listDirectory
    mocks.listDirectory.mockClear()
    expect(await loadWorkbenchRhythmData("/books/err", { dataVersion: 1 })).toBe(recovered)
    expect(mocks.listDirectory).not.toHaveBeenCalled()

    // Partial readFile failure skips snapshot caching; chapter without mtime_ms skips perChapter caching
    const nodes = [
      makeFileNode("ch01.md", "/books/part/wiki/chapters/ch01.md", 1000),
      makeFileNode("ch02.md", "/books/part/wiki/chapters/ch02.md", 0),
    ]
    mocks.listDirectory.mockResolvedValueOnce(nodes)
    mocks.readFile.mockImplementation(async (p) => {
      if (p.endsWith("ch01.md")) throw new Error("read fail")
      return "# 第二章\n正文"
    })
    const partial = await loadWorkbenchRhythmData("/books/part", { dataVersion: 2 })
    expect(partial?.totalChapters).toBe(2)
    expect(getCachedWorkbenchRhythmSnapshot("/books/part", 2)).toBeUndefined()
    expect(mocks.warn).toHaveBeenCalledWith(
      "[workbench-rhythm]",
      "readFile chapter failed",
      expect.objectContaining({ error: "read fail" }),
    )

    // >60 chapters slices last 60 while preserving totalBookChapters
    const manyNodes = Array.from({ length: 65 }, (_, i) =>
      makeFileNode(`ch-${String(i + 1).padStart(3, "0")}.md`, `/books/big/wiki/chapters/ch-${i + 1}.md`, 2000 + i),
    )
    mocks.readFile.mockResolvedValue("# 标题\n正文内容")
    const big = await loadWorkbenchRhythmData("/books/big", {
      chapterEntries: manyNodes,
      status: null,
      dataVersion: 5,
    })
    expect(big?.totalChapters).toBe(60)
    expect(big?.totalBookChapters).toBe(65)
    expect(getCachedWorkbenchRhythmSnapshot("/books/big", 5)).toEqual(big)

    // New dataVersion with identical mtime_ms reuses perChapter cache without calling readFile
    mocks.readFile.mockClear()
    const bigV6 = await loadWorkbenchRhythmData("/books/big", {
      chapterEntries: manyNodes,
      status: null,
      dataVersion: 6,
    })
    expect(bigV6?.totalChapters).toBe(60)
    expect(mocks.readFile).not.toHaveBeenCalled()

    // Rejected preloaded chapterEntries and status promises degrade gracefully
    const preRejected = await loadWorkbenchRhythmData("/books/pre-err", {
      chapterEntries: Promise.reject(new Error("preloaded entries err")),
      status: Promise.reject(new Error("preloaded status err")),
      dataVersion: 1,
    })
    expect(preRejected?.totalChapters).toBe(0)
    expect(mocks.warn).toHaveBeenCalledWith(
      "[workbench-rhythm] preloaded chapterEntries failed",
      "preloaded entries err",
    )
    expect(mocks.warn).toHaveBeenCalledWith(
      "[workbench-rhythm] preloaded status failed",
      "preloaded status err",
    )

    // Project reset clears cache
    runRegisteredProjectResetCallbacks()
    expect(getCachedWorkbenchRhythmSnapshot("/books/big", 5)).toBeUndefined()
  })

  it("renders WorkbenchRhythmPanel in fallback-bars mode, ECharts mode, empty-daily mode, and async loading mode", async () => {
    const onSelectChapter = vi.fn()

    // Empty initialData -> returns null
    const emptyRender = render(
      <WorkbenchRhythmPanel projectPath="/books/demo" initialData={null} onSelectChapter={onSelectChapter} />,
    )
    expect(emptyRender.container.firstChild).toBeNull()

    // Rich initialData with fallback bars (canRenderCanvasCharts = false) and active daily grid
    const richData: WorkbenchRhythmData = deriveWorkbenchRhythmData({
      chapters: [
        { filePath: "/b/ch01.md", fileName: "ch01.md", content: "# 一\n" + "字".repeat(1500) },
        { filePath: "/b/ch02.md", fileName: "ch02.md", content: "# 二\n" + "字".repeat(600) },
      ],
      status: makeStatus({
        book_optimization: {
          phase: "paused",
          queue: [1, 2],
          perChapter: {
            1: { status: "accepted", after: { overallPassed: true, sixDimMedian: 9.3 } },
            2: { status: "failed", after: { overallPassed: false, sixDimMedian: 6.5 } },
          },
        },
      }),
      ledgerEvents: [makeEvent("2026-12-09T10:00:00Z", 1)],
      totalBookChapters: 70,
    })

    emptyRender.rerender(
      <WorkbenchRhythmPanel
        projectPath="/books/demo"
        initialData={richData}
        onSelectChapter={onSelectChapter}
      />,
    )
    expect(screen.getByTestId("workbench-rhythm-panel")).toBeInTheDocument()
    expect(screen.getByText(/2\/70/)).toBeInTheDocument()
    expect(screen.getByTestId("workbench-rhythm-fallback")).toBeInTheDocument()
    expect(screen.getByTestId("workbench-rhythm-daily-grid")).toBeInTheDocument()

    // Click chapter tile and fallback bar
    const tiles = screen.getAllByTestId("workbench-rhythm-tile")
    fireEvent.click(tiles[0]!)
    expect(onSelectChapter).toHaveBeenCalledWith("/b/ch01.md")

    const fallbackBtns = screen.getByTestId("workbench-rhythm-fallback").querySelectorAll("button")
    fireEvent.click(fallbackBtns[1]!)
    expect(onSelectChapter).toHaveBeenCalledWith("/b/ch02.md")

    // Switch to ECharts mode & empty daily activity & null latestScore
    mocks.canRenderCanvasCharts.mockReturnValue(true)
    const noDailyData: WorkbenchRhythmData = {
      ...richData,
      hasDailyActivity: false,
      dailyActivity: [],
      latestScore: null,
      totalBookChapters: 2,
    }
    emptyRender.rerender(
      <WorkbenchRhythmPanel
        projectPath="/books/demo"
        initialData={noDailyData}
        onSelectChapter={onSelectChapter}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("mock-rhythm-echarts")).toBeInTheDocument()
    })
    expect(screen.getByTestId("workbench-rhythm-daily-empty")).toBeInTheDocument()

    onSelectChapter.mockClear()
    fireEvent.click(screen.getByTestId("mock-echarts-select-0"))
    fireEvent.click(screen.getByTestId("mock-echarts-select-oob"))
    expect(onSelectChapter).toHaveBeenCalledTimes(1)
    expect(onSelectChapter).toHaveBeenCalledWith("/b/ch01.md")

    cleanup()

    // Async load mode without initialData: load, cached reuse, project change, non-Tauri, and unmount cancel
    mocks.canRenderCanvasCharts.mockReturnValue(false)
    mocks.listDirectory.mockResolvedValue([makeFileNode("ch01.md", "/books/async1/wiki/chapters/ch01.md", 100)])
    mocks.readFile.mockResolvedValue("# 第一章\n正文内容")

    const asyncRender = render(
      <WorkbenchRhythmPanel projectPath="/books/async1" dataVersion={1} onSelectChapter={onSelectChapter} />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("workbench-rhythm-panel")).toBeInTheDocument()
    })

    // Pre-populate snapshot cache for dataVersion=2, then rerender to hit cachedSnapshot inside useEffect
    await loadWorkbenchRhythmData("/books/async1", { dataVersion: 2 })
    mocks.listDirectory.mockClear()
    asyncRender.rerender(
      <WorkbenchRhythmPanel projectPath="/books/async1" dataVersion={2} onSelectChapter={onSelectChapter} />,
    )
    expect(screen.getByTestId("workbench-rhythm-panel")).toBeInTheDocument()
    expect(mocks.listDirectory).not.toHaveBeenCalled()

    // Switch projectPath with pending listDirectory and unmount before resolution
    const pendingDir = deferred<FileNode[]>()
    mocks.listDirectory.mockReturnValueOnce(pendingDir.promise)
    asyncRender.rerender(
      <WorkbenchRhythmPanel projectPath="/books/async2" dataVersion={1} onSelectChapter={onSelectChapter} />,
    )
    expect(screen.queryByTestId("workbench-rhythm-panel")).not.toBeInTheDocument()
    asyncRender.unmount()
    await act(async () => {
      pendingDir.resolve([])
      await pendingDir.promise
    })

    // Non-Tauri clears panel
    mocks.isTauri.mockReturnValue(false)
    const webPanel = render(<WorkbenchRhythmPanel projectPath="/books/web" dataVersion={1} />)
    expect(webPanel.container.firstChild).toBeNull()
  })
})
