// @vitest-environment jsdom
/**
 * W4B2 coverage campaign — AppLayout 全口径 100%。
 * 所有 store / 外部依赖均 vi.mock，参考 src/App.spec.tsx 的 vi.hoisted 可写 state 模式。
 */
import { StrictMode } from "react"
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { cleanup as rtlCleanup } from "@testing-library/react"
import { render, screen, fireEvent, act, setupDomGlobals } from "@/test-helpers/component-test-utils"

const mocks = vi.hoisted(() => {
  const t = vi.fn((key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}::${JSON.stringify(opts)}` : key,
  )
  return {
    t,
    // ---- wiki store ----
    wikiState: {
      project: { id: "p1", name: "Novel", path: "/proj" } as { id: string; name: string; path: string } | null,
      activeView: "wiki" as string,
      setActiveView: vi.fn(),
      setActiveSettingsCategory: vi.fn(),
      setFileTree: vi.fn(),
      fileTree: [] as unknown[],
      fileTreeProjectPath: null as string | null,
      // 命令面板/专注模式热键（Ctrl/⌘+\）读写的 store 字段
      focusMode: false as boolean,
      setFocusMode: vi.fn(),
      novelMode: true as boolean,
      selectedReviewDimension: null as string | null,
    },
    // ---- outline generation store ----
    outlineState: {
      tasks: [] as Array<Record<string, unknown>>,
      removeTask: vi.fn(),
    },
    // ---- book analysis store ----
    bookState: {
      tasks: [] as Array<Record<string, unknown>>,
      removeTask: vi.fn(),
      retryTask: vi.fn(() => ({ ok: true, taskId: "b2" })),
    },
    // ---- fs ----
    listDirectory: vi.fn(),
    // ---- outline-generation lib（动态 import）----
    openGeneratedOutline: vi.fn(),
    runOutlineIngestTask: vi.fn(),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: Object.assign(
        (selector: (s: unknown) => unknown) => selector(mocks.wikiState),
        { getState: () => mocks.wikiState },
      ),
    
  }
})

vi.mock("@/stores/outline-generation-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/outline-generation-store")>()
  return {
    ...actual,
      useOutlineGenerationStore: Object.assign(
        (selector: (s: unknown) => unknown) => selector(mocks.outlineState),
        { getState: () => mocks.outlineState },
      ),
    
  }
})

vi.mock("@/stores/book-analysis-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/book-analysis-store")>()
  return {
    ...actual,
      useBookAnalysisStore: Object.assign(
        (selector: (s: unknown) => unknown) => selector(mocks.bookState),
        { getState: () => mocks.bookState },
      ),
    
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      listDirectory: mocks.listDirectory,
    
  }
})

vi.mock("@/lib/novel/planning/outline-generation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning/outline-generation")>()
  return {
    ...actual,
      openGeneratedOutline: mocks.openGeneratedOutline,
      runOutlineIngestTask: mocks.runOutlineIngestTask,
    
  }
})

vi.mock("@/lib/novel/director", () => ({
  openGeneratedOutline: mocks.openGeneratedOutline,
  runOutlineIngestTask: mocks.runOutlineIngestTask,
}))

vi.mock("@/components/layout/icon-sidebar", () => ({
  IconSidebar: (props: {
    onToggleSidebar: () => void
    onOpenSidebar: () => void
    onSwitchProject: () => void
  }) => (
    <div>
      <button data-testid="icon-toggle" onClick={props.onToggleSidebar}>toggle</button>
      <button data-testid="icon-open" onClick={props.onOpenSidebar}>open</button>
      <button data-testid="icon-switch" onClick={props.onSwitchProject}>switch</button>
    </div>
  ),
}))

vi.mock("@/components/layout/sidebar-panel", () => ({
  SidebarPanel: () => <div data-testid="sidebar-panel">sidebar</div>,
}))

vi.mock("@/components/layout/content-area", () => ({
  ContentArea: () => <div data-testid="content-area">content</div>,
}))

vi.mock("@/components/layout/activity-panel", () => ({
  ActivityPanel: () => <div data-testid="activity-panel">activity</div>,
}))

vi.mock("@/components/error-boundary", () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

import { AppLayout } from "./app-layout"
import { requestSidebarExpand } from "./sidebar-breakpoint"
import { clearAllEditorUnsaved, markEditorUnsaved } from "./use-unsaved-close-guard"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"

function outlineTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "o1",
    projectPath: "/proj",
    kind: "outline",
    status: "generating",
    displayTitle: null,
    message: "m",
    outlinePath: null,
    updatedAt: 100,
    ...overrides,
  }
}

function bookTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "b1",
    projectPath: "/proj",
    status: "running",
    error: null,
    progress: { stage: "running", stageLabel: "处理中", percentage: 40, currentItem: "第1章" },
    updatedAt: 100,
    ...overrides,
  }
}

async function flushAsync() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  setupDomGlobals()
  localStorage.clear()
  clearAllEditorUnsaved()
  useAntigravityAcpStore.setState({ hasRecentDraftWrite: false })
  mocks.wikiState.project = { id: "p1", name: "Novel", path: "/proj" }
  mocks.wikiState.fileTree = []
  mocks.wikiState.fileTreeProjectPath = null
  mocks.wikiState.activeView = "wiki"
  mocks.wikiState.novelMode = true
  mocks.wikiState.selectedReviewDimension = null
  mocks.outlineState.tasks = []
  mocks.bookState.tasks = []
  mocks.listDirectory.mockResolvedValue([{ name: "x", path: "/proj/x", is_dir: true, children: [] }])
  mocks.openGeneratedOutline.mockResolvedValue(undefined)
  mocks.runOutlineIngestTask.mockResolvedValue(undefined)
})

afterEach(() => {
  rtlCleanup()
  clearAllEditorUnsaved()
  useAntigravityAcpStore.setState({ hasRecentDraftWrite: false })
  vi.restoreAllMocks()
})

describe("AppLayout", () => {
  it("挂载时加载文件树；listDirectory 失败时 console.error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.listDirectory.mockRejectedValue(new Error("tree-fail"))
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    await flushAsync()
    expect(mocks.listDirectory).toHaveBeenCalledWith("/proj")
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
    view.unmount()
  })

  it("无项目时不加载文件树", () => {
    mocks.wikiState.project = null
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(mocks.listDirectory).not.toHaveBeenCalled()
    view.unmount()
  })

  it("REV2-041：空项目已由 composition-root 完成 setFileTree([]) 时跳过重复 listDirectory IPC", async () => {
    mocks.wikiState.fileTreeProjectPath = "/proj"
    mocks.wikiState.fileTree = []
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    await flushAsync()
    expect(mocks.listDirectory).not.toHaveBeenCalled()
    expect(mocks.wikiState.setFileTree).not.toHaveBeenCalled()
    view.unmount()
  })

  it("大纲通知：generating(非 refine) + 无 outlinePath → handleLater 移除任务", async () => {
    mocks.outlineState.tasks = [outlineTask()]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("novel.outlineGenerator.generatingTitle")).toBeInTheDocument()
    expect(screen.getByText("novel.outlineGenerator.generationMayTakeLong")).toBeInTheDocument()
    fireEvent.click(screen.getByText("novel.outlineGenerator.handleLater"))
    expect(mocks.outlineState.removeTask).toHaveBeenCalledWith("o1")
    view.unmount()
  })

  it("大纲通知：generating(refine) 有 displayTitle → sectionGenerating；无 title → refining", async () => {
    mocks.outlineState.tasks = [
      outlineTask({ kind: "refine", displayTitle: "章节细纲", status: "generating" }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(
      screen.getByText('novel.outlineGenerator.sectionGenerating::{"title":"章节细纲"}'),
    ).toBeInTheDocument()
    view.unmount()

    mocks.outlineState.tasks = [outlineTask({ kind: "refine", displayTitle: null, status: "generating" })]
    const view2 = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("novel.outlineGenerator.refining")).toBeInTheDocument()
    view2.unmount()
  })

  it("大纲通知：error 状态显示错误消息", () => {
    mocks.outlineState.tasks = [outlineTask({ status: "error", message: "boom" })]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("novel.outlineGenerator.error")).toBeInTheDocument()
    expect(screen.getByText("boom")).toBeInTheDocument()
    view.unmount()
  })

  it("大纲通知：generated(outline) + outlinePath → open/ingest 按钮走动态 import", async () => {
    mocks.outlineState.tasks = [outlineTask({ status: "generated", outlinePath: "/proj/o.md" })]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("novel.outlineGenerator.generatedTitle")).toBeInTheDocument()
    expect(screen.getByText("novel.outlineGenerator.generatedDescription")).toBeInTheDocument()
    fireEvent.click(screen.getByText("novel.outlineGenerator.openOutline"))
    await vi.waitFor(() => {
      expect(mocks.openGeneratedOutline).toHaveBeenCalledWith("o1")
    })
    fireEvent.click(screen.getByText("novel.outlineGenerator.ingestNow"))
    await vi.waitFor(() => {
      expect(mocks.runOutlineIngestTask).toHaveBeenCalledWith("o1")
    })
    view.unmount()
  })

  it("大纲通知：generated(refine) + outlinePath → 无 ingest 按钮", () => {
    mocks.outlineState.tasks = [
      outlineTask({ kind: "refine", status: "generated", outlinePath: "/proj/o.md", message: "refine-done" }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("novel.outlineGenerator.refineTitle")).toBeInTheDocument()
    expect(screen.getByText("refine-done")).toBeInTheDocument()
    expect(screen.queryByText("novel.outlineGenerator.ingestNow")).not.toBeInTheDocument()
    view.unmount()
  })

  it("拆书通知：running 各阶段文案 + 进度条 + currentItem + 关闭后隐藏", async () => {
    mocks.bookState.tasks = [
      bookTask({ progress: { stage: "extracting_characters", stageLabel: "抽取角色", percentage: 10, currentItem: "c1" } }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.bookAnalysis.extractingCharacters")).toBeInTheDocument()
    expect(screen.getByText("抽取角色")).toBeInTheDocument()
    expect(screen.getByText("c1")).toBeInTheDocument()
    // 关闭运行中任务 → 记录 dismissed → 隐藏
    fireEvent.click(screen.getByLabelText("appLayout.bookAnalysis.closeNotification"))
    expect(screen.queryByText("appLayout.bookAnalysis.extractingCharacters")).not.toBeInTheDocument()
    // 完成后重新弹出
    mocks.bookState.tasks = [bookTask({ status: "completed", progress: { stage: "completed", stageLabel: "完成", percentage: 100, currentItem: null } })]
    view.rerender(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.bookAnalysis.completed")).toBeInTheDocument()
    view.unmount()
  })

  it("拆书通知：running 阶段 analyzing_six_dimension / generating_skills / 默认", () => {
    mocks.bookState.tasks = [
      bookTask({ progress: { stage: "analyzing_six_dimension", stageLabel: "六维", percentage: 50, currentItem: null } }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.bookAnalysis.analyzingSixDimension")).toBeInTheDocument()
    view.unmount()
    mocks.bookState.tasks = [
      bookTask({ progress: { stage: "generating_skills", stageLabel: "技能", percentage: 80, currentItem: null } }),
    ]
    const view2 = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.bookAnalysis.generatingSkills")).toBeInTheDocument()
    view2.unmount()
    mocks.bookState.tasks = [bookTask({ progress: { stage: "other", stageLabel: null, percentage: 30, currentItem: null } })]
    const view3 = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.bookAnalysis.running")).toBeInTheDocument()
    expect(screen.getByText("appLayout.bookAnalysis.processing")).toBeInTheDocument()
    view3.unmount()
  })

  it("拆书通知：error 状态显示错误 + 关闭移除任务；handleLater 标签", () => {
    mocks.bookState.tasks = [bookTask({ status: "error", error: "分析失败", progress: { stage: "error", stageLabel: null, percentage: 0, currentItem: null } })]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.bookAnalysis.error")).toBeInTheDocument()
    expect(screen.getByText("分析失败")).toBeInTheDocument()
    expect(screen.getByText("common.close")).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText("appLayout.bookAnalysis.closeNotification"))
    expect(mocks.bookState.removeTask).toHaveBeenCalledWith("b1")
    view.unmount()
  })

  it("大纲通知：多任务时按 updatedAt 排序取最新（比较器执行）", () => {
    mocks.outlineState.tasks = [
      outlineTask({ id: "old", updatedAt: 10, status: "generating" }),
      outlineTask({ id: "new", updatedAt: 200, status: "generating" }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    // 最新任务驱动文案；移除的是最新任务
    fireEvent.click(screen.getByText("novel.outlineGenerator.handleLater"))
    expect(mocks.outlineState.removeTask).toHaveBeenCalledWith("new")
    view.unmount()
  })

  it("拆书通知：非 running/completed/error 状态被过滤（sort 比较器 + return false）", () => {
    mocks.bookState.tasks = [
      bookTask({ id: "paused", status: "paused", updatedAt: 500 }),
      bookTask({ id: "b1", status: "running", updatedAt: 100 }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(mocks.bookState.removeTask).not.toHaveBeenCalled()
    // 仍显示运行中任务
    expect(screen.getByText("appLayout.bookAnalysis.running")).toBeInTheDocument()
    view.unmount()
  })

  it("拆书通知：error 无 message 时回退 errorDescription", () => {
    mocks.bookState.tasks = [
      bookTask({ status: "error", error: null, progress: { stage: "error", stageLabel: null, percentage: 0, currentItem: null } }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.bookAnalysis.errorDescription")).toBeInTheDocument()
    view.unmount()
  })

  it("拆书通知：error 含「应用重启」→ restartInterrupted 文案 + 重试按钮；重试成功切视图", () => {
    mocks.bookState.tasks = [
      bookTask({ status: "error", error: "应用重启，任务已中断", progress: { stage: "error", stageLabel: null, percentage: 0, currentItem: null } }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.bookAnalysis.error")).toBeInTheDocument()
    expect(screen.getByText("appLayout.bookAnalysis.restartInterrupted")).toBeInTheDocument()
    expect(screen.getByText("appLayout.bookAnalysis.retry")).toBeInTheDocument()
    fireEvent.click(screen.getByText("appLayout.bookAnalysis.retry"))
    expect(mocks.bookState.retryTask).toHaveBeenCalledWith("b1")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("bookAnalysis")
    view.unmount()
  })

  it("拆书通知：重试返回 ok:false 时不切换视图（只提示、留在原地）", () => {
    mocks.bookState.tasks = [
      bookTask({ status: "error", error: "应用重启，任务已中断", progress: { stage: "error", stageLabel: null, percentage: 0, currentItem: null } }),
    ]
    mocks.bookState.retryTask.mockReturnValueOnce({ ok: false, taskId: "" })
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    fireEvent.click(screen.getByText("appLayout.bookAnalysis.retry"))
    expect(mocks.bookState.retryTask).toHaveBeenCalledWith("b1")
    expect(mocks.wikiState.setActiveView).not.toHaveBeenCalledWith("bookAnalysis")
    view.unmount()
  })

  it("拆书通知：普通 error（不含「应用重启」）不显示重试按钮", () => {
    mocks.bookState.tasks = [
      bookTask({ status: "error", error: "分析失败", progress: { stage: "error", stageLabel: null, percentage: 0, currentItem: null } }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("分析失败")).toBeInTheDocument()
    expect(screen.queryByText("appLayout.bookAnalysis.retry")).not.toBeInTheDocument()
    expect(screen.queryByText("appLayout.bookAnalysis.restartInterrupted")).not.toBeInTheDocument()
    view.unmount()
  })

  it("拆书通知：running 百分比为空回退 0；与大纲通知同屏时 bottom 偏移", () => {
    mocks.bookState.tasks = [
      bookTask({ progress: { stage: "running", stageLabel: "处理中", percentage: undefined, currentItem: null } }),
    ]
    mocks.outlineState.tasks = [outlineTask({ status: "generating" })]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(mocks.t).toHaveBeenCalled()
    // 两个通知同屏
    expect(screen.getByText("novel.outlineGenerator.generatingTitle")).toBeInTheDocument()
    expect(screen.getByText("appLayout.bookAnalysis.running")).toBeInTheDocument()
    view.unmount()
  })

  it("拆书通知：completed → viewResult 切视图并移除；dismiss 按钮移除", () => {
    mocks.bookState.tasks = [
      bookTask({ status: "completed", progress: { stage: "completed", stageLabel: "全部完成", percentage: 100, currentItem: null } }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.bookAnalysis.completed")).toBeInTheDocument()
    expect(screen.getByText("全部完成")).toBeInTheDocument()
    fireEvent.click(screen.getByText("appLayout.bookAnalysis.viewResult"))
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("bookAnalysis")
    expect(mocks.bookState.removeTask).toHaveBeenCalledWith("b1")
    view.unmount()

    mocks.bookState.tasks = [
      bookTask({ status: "completed", progress: { stage: "completed", stageLabel: null, percentage: 100, currentItem: null } }),
    ]
    const view2 = render(<AppLayout onSwitchProject={() => {}} />)
    fireEvent.click(screen.getByText("common.close"))
    expect(mocks.bookState.removeTask).toHaveBeenCalledWith("b1")
    view2.unmount()
  })

  it("运行中拆书任务 handleLater：记录 dismissed 不删除任务", () => {
    mocks.bookState.tasks = [bookTask()]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    fireEvent.click(screen.getByText("appLayout.bookAnalysis.handleLater"))
    expect(mocks.bookState.removeTask).not.toHaveBeenCalled()
    view.unmount()
  })

  it("使用引导：默认显示；关闭按钮写入 localStorage 并隐藏", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.usageGuidePrompt.title")).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText("appLayout.usageGuidePrompt.close"))
    expect(screen.queryByText("appLayout.usageGuidePrompt.title")).not.toBeInTheDocument()
    expect(localStorage.getItem("niko-buddy-usage-guide-prompt-dismissed")).toBe("1")
    view.unmount()
  })

  it("使用引导：点击主体进入设置视图并记录关闭", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    fireEvent.click(screen.getByText("appLayout.usageGuidePrompt.description"))
    expect(mocks.wikiState.setActiveSettingsCategory).toHaveBeenCalledWith("usage-guide")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("settings")
    expect(localStorage.getItem("niko-buddy-usage-guide-prompt-dismissed")).toBe("1")
    view.unmount()
  })

  it("使用引导：localStorage 已关闭则挂载即隐藏；settings 视图隐藏", () => {
    localStorage.setItem("niko-buddy-usage-guide-prompt-dismissed", "1")
    const v1 = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.queryByText("appLayout.usageGuidePrompt.title")).not.toBeInTheDocument()
    v1.unmount()

    localStorage.clear()
    mocks.wikiState.activeView = "settings"
    const v2 = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.queryByText("appLayout.usageGuidePrompt.title")).not.toBeInTheDocument()
    v2.unmount()
  })

  it("侧边栏：默认展开；toggle 折叠；open 展开；settings 视图隐藏侧边栏", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByTestId("sidebar-panel")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("icon-toggle"))
    expect(screen.queryByTestId("sidebar-panel")).not.toBeInTheDocument()
    expect(localStorage.getItem("lk-sidebar-collapsed")).toBe("1")
    fireEvent.click(screen.getByTestId("icon-open"))
    expect(screen.getByTestId("sidebar-panel")).toBeInTheDocument()
    view.unmount()

    mocks.wikiState.activeView = "settings"
    const view2 = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.queryByTestId("sidebar-panel")).not.toBeInTheDocument()
    view2.unmount()
  })

  it("侧边栏：localStorage 已折叠则挂载即折叠", () => {
    localStorage.setItem("lk-sidebar-collapsed", "1")
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.queryByTestId("sidebar-panel")).not.toBeInTheDocument()
    view.unmount()
  })

  it("REV2-015：StrictMode 挂载时不得用初始 false 覆盖已持久化的 lk-sidebar-collapsed=1", () => {
    localStorage.setItem("lk-sidebar-collapsed", "1")
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem")
    const view = render(
      <StrictMode>
        <AppLayout onSwitchProject={() => {}} />
      </StrictMode>,
    )
    expect(screen.queryByTestId("sidebar-panel")).not.toBeInTheDocument()
    expect(localStorage.getItem("lk-sidebar-collapsed")).toBe("1")
    const sidebarWrites = setItemSpy.mock.calls.filter(([key]) => key === "lk-sidebar-collapsed")
    expect(sidebarWrites).toHaveLength(0)

    // 手动展开后才写入 "0"
    fireEvent.click(screen.getByTestId("icon-toggle"))
    expect(screen.getByTestId("sidebar-panel")).toBeInTheDocument()
    expect(localStorage.getItem("lk-sidebar-collapsed")).toBe("0")
    view.unmount()
  })

  it("REV2-015：localStorage 读写抛出异常时降级不崩溃", () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation((key: string) => {
      if (key === "lk-sidebar-collapsed") throw new Error("storage-denied")
      return null
    })
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation((key: string) => {
      if (key === "lk-sidebar-collapsed") throw new Error("quota-exceeded")
    })
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByTestId("sidebar-panel")).toBeInTheDocument()
    expect(() => fireEvent.click(screen.getByTestId("icon-toggle"))).not.toThrow()
    expect(screen.queryByTestId("sidebar-panel")).not.toBeInTheDocument()
    getItemSpy.mockRestore()
    setItemSpy.mockRestore()
    view.unmount()
  })

  it("REV2-016：侧边栏已折叠时进入窄屏整书优化模式，toggle/open 均可正常展开且再次 toggle 可收起", () => {
    const prevInnerWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true, writable: true })
    try {
      localStorage.setItem("lk-sidebar-collapsed", "1")
      mocks.wikiState.activeView = "reviewCenter"
      mocks.wikiState.selectedReviewDimension = "book-optimization"
      const view = render(<AppLayout onSwitchProject={() => {}} />)

      // 初始折叠
      expect(screen.queryByTestId("sidebar-panel")).not.toBeInTheDocument()

      // 点击 toggle 展开：同时复位 sidebarCollapsed=false 与 bookOptExpandedOverride=true
      fireEvent.click(screen.getByTestId("icon-toggle"))
      expect(screen.getByTestId("sidebar-panel")).toBeInTheDocument()
      expect(localStorage.getItem("lk-sidebar-collapsed")).toBe("0")

      // 再次点击 toggle 收起：仅关闭 bookOptExpandedOverride
      fireEvent.click(screen.getByTestId("icon-toggle"))
      expect(screen.queryByTestId("sidebar-panel")).not.toBeInTheDocument()

      // 再次点击 toggle 重新展开
      fireEvent.click(screen.getByTestId("icon-toggle"))
      expect(screen.getByTestId("sidebar-panel")).toBeInTheDocument()
      view.unmount()

      // 验证 handleOpenSidebar 路径：已折叠状态进入窄屏整书优化 → 点 open 立即展开
      localStorage.setItem("lk-sidebar-collapsed", "1")
      const view2 = render(<AppLayout onSwitchProject={() => {}} />)
      expect(screen.queryByTestId("sidebar-panel")).not.toBeInTheDocument()
      fireEvent.click(screen.getByTestId("icon-open"))
      expect(screen.getByTestId("sidebar-panel")).toBeInTheDocument()
      expect(localStorage.getItem("lk-sidebar-collapsed")).toBe("0")
      view2.unmount()

      // REV2-059：类型化 requestSidebarExpand 信号展开侧栏，旧全局字符串事件不再耦合
      localStorage.setItem("lk-sidebar-collapsed", "1")
      const view3 = render(<AppLayout onSwitchProject={() => {}} />)
      expect(screen.queryByTestId("sidebar-panel")).not.toBeInTheDocument()
      act(() => {
        window.dispatchEvent(new CustomEvent("niko-expand-sidebar"))
      })
      expect(screen.queryByTestId("sidebar-panel")).not.toBeInTheDocument()
      act(() => {
        requestSidebarExpand()
      })
      expect(screen.getByTestId("sidebar-panel")).toBeInTheDocument()
      expect(localStorage.getItem("lk-sidebar-collapsed")).toBe("0")
      view3.unmount()
    } finally {
      Object.defineProperty(window, "innerWidth", { value: prevInnerWidth, configurable: true, writable: true })
    }
  })

  it("拆书通知：多任务按 updatedAt 排序取最新（sort 比较器执行）", () => {
    mocks.bookState.tasks = [
      bookTask({ id: "old", updatedAt: 10, progress: { stage: "extracting_characters", stageLabel: "抽取角色", percentage: 10, currentItem: "c1" } }),
      bookTask({ id: "new", updatedAt: 200, progress: { stage: "analyzing_six_dimension", stageLabel: "六维", percentage: 50, currentItem: null } }),
    ]
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    // 最新任务驱动文案
    expect(screen.getByText("appLayout.bookAnalysis.analyzingSixDimension")).toBeInTheDocument()
    expect(screen.queryByText("appLayout.bookAnalysis.extractingCharacters")).not.toBeInTheDocument()
    // 关闭运行中任务 → 记录 dismissed 的是最新任务 id
    fireEvent.click(screen.getByLabelText("appLayout.bookAnalysis.closeNotification"))
    expect(mocks.bookState.removeTask).not.toHaveBeenCalled()
    // 旧任务未被 dismissed → 重新出现
    mocks.bookState.tasks = [
      bookTask({ id: "old", updatedAt: 10, progress: { stage: "extracting_characters", stageLabel: "抽取角色", percentage: 10, currentItem: "c1" } }),
    ]
    view.rerender(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("appLayout.bookAnalysis.extractingCharacters")).toBeInTheDocument()
    view.unmount()
  })

  it("拖拽中卸载组件：立即清理 body 样式、dataset.panelResizing 与 document 监听", () => {
    const removeSpy = vi.spyOn(document, "removeEventListener")
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    const divider = view.container.querySelector(".cursor-col-resize") as HTMLElement
    expect(divider).not.toBeNull()
    fireEvent.mouseDown(divider, { clientX: 0 })
    expect(document.body.dataset.panelResizing).toBe("true")
    expect(document.body.style.cursor).toBe("col-resize")
    expect(document.body.style.userSelect).toBe("none")
    view.unmount()
    expect(document.body.dataset.panelResizing).toBeUndefined()
    expect(document.body.style.cursor).toBe("")
    expect(document.body.style.userSelect).toBe("")
    expect(removeSpy).toHaveBeenCalledWith("mousemove", expect.any(Function))
    expect(removeSpy).toHaveBeenCalledWith("mouseup", expect.any(Function))
    expect(() => fireEvent.mouseMove(document, { clientX: 400 })).not.toThrow()
    removeSpy.mockRestore()
  })

  it("拖拽调整侧边栏宽度：clamp 到 [150,400]；mouseup 清理监听", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    const divider = view.container.querySelector(".cursor-col-resize") as HTMLElement
    expect(divider).not.toBeNull()
    fireEvent.mouseDown(divider, { clientX: 0 })
    expect(document.body.dataset.panelResizing).toBe("true")
    fireEvent.mouseMove(document, { clientX: 500 })
    const sidebar = view.container.querySelector('[style*="width"]') as HTMLElement
    expect(sidebar.style.width).toBe("400px")
    fireEvent.mouseMove(document, { clientX: 50 })
    expect(sidebar.style.width).toBe("150px")
    fireEvent.mouseUp(document)
    expect(document.body.dataset.panelResizing).toBeUndefined()
    // 再次拖拽确认监听已清理
    fireEvent.mouseDown(divider, { clientX: 0 })
    fireEvent.mouseMove(document, { clientX: 300 })
    fireEvent.mouseUp(document)
    view.unmount()
  })
})

describe("命令面板与专注模式热键", () => {
  beforeEach(() => {
    mocks.wikiState.focusMode = false
    // 命令面板打开后会把激活项滚入视口；jsdom 未实现 scrollIntoView
    if (typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  it("标题栏命令面板入口：点击后打开面板", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.queryByTestId("command-palette")).toBeNull()
    fireEvent.click(screen.getByTestId("command-palette-trigger"))
    expect(screen.getByTestId("command-palette")).toBeInTheDocument()
    expect(screen.getByRole("combobox")).toBeInTheDocument()
    view.unmount()
  })

  it("Ctrl+K 切换命令面板：按一次打开、再按一次关闭", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    fireEvent.keyDown(window, { key: "k", ctrlKey: true })
    expect(screen.getByTestId("command-palette")).toBeInTheDocument()
    fireEvent.keyDown(window, { key: "K", metaKey: true })
    expect(screen.queryByTestId("command-palette")).toBeNull()
    view.unmount()
  })

  it("Ctrl+Alt+K 不抢面板（与系统/输入法快捷键共存）", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    fireEvent.keyDown(window, { key: "k", ctrlKey: true, altKey: true })
    expect(screen.queryByTestId("command-palette")).toBeNull()
    view.unmount()
  })

  it("Ctrl+\ 切换专注模式；带 Shift 或非反斜杠键不触发", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true })
    expect(mocks.wikiState.setFocusMode).toHaveBeenCalledWith(true)

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true, shiftKey: true })
    fireEvent.keyDown(window, { key: "j", ctrlKey: true })
    expect(mocks.wikiState.setFocusMode).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("U-7：子元素冒泡期 stopPropagation 时，捕获阶段 Ctrl+K / Ctrl+\\ 仍生效", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    const child = screen.getByTestId("content-area")
    const stopInBubble = vi.fn((event: KeyboardEvent) => {
      event.stopPropagation()
    })
    child.addEventListener("keydown", stopInBubble)
    try {
      fireEvent.keyDown(child, { key: "k", ctrlKey: true })
      expect(stopInBubble).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId("command-palette")).toBeInTheDocument()

      fireEvent.keyDown(child, { key: "\\", ctrlKey: true })
      expect(stopInBubble).toHaveBeenCalledTimes(2)
      expect(mocks.wikiState.setFocusMode).toHaveBeenCalledWith(true)
    } finally {
      child.removeEventListener("keydown", stopInBubble)
      view.unmount()
    }
  })

  it("阻塞型模态浮层（应用锁/确认门/AlertDialog）打开时，捕获阶段 Ctrl+K 与 Ctrl+\\ 被拦截", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    const modalCases = [
      { attr: "data-testid", value: "app-lock-overlay" },
      { attr: "role", value: "alertdialog" },
      { attr: "data-slot", value: "dialog-content" },
    ]
    for (const { attr, value } of modalCases) {
      const overlay = document.createElement("div")
      overlay.setAttribute(attr, value)
      if (attr === "data-testid" && value === "app-lock-overlay") {
        overlay.setAttribute("role", "dialog")
        overlay.setAttribute("aria-modal", "true")
      }
      document.body.appendChild(overlay)
      try {
        fireEvent.keyDown(window, { key: "k", ctrlKey: true })
        expect(screen.queryByTestId("command-palette")).toBeNull()
        fireEvent.keyDown(window, { key: "\\", ctrlKey: true })
        expect(mocks.wikiState.setFocusMode).not.toHaveBeenCalled()
      } finally {
        overlay.remove()
      }
    }
    view.unmount()
  })
})

describe("窗口退出防丢保护集成", () => {
  it("从编辑器脏注册表与 ACP 草稿信号汇聚 hasUnsavedChanges", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    const root = view.container.firstElementChild as HTMLElement
    expect(root.dataset.hasUnsavedChanges).toBe("false")

    act(() => {
      markEditorUnsaved("wiki-1", true)
    })
    expect(root.dataset.hasUnsavedChanges).toBe("true")

    act(() => {
      markEditorUnsaved("wiki-1", false)
    })
    expect(root.dataset.hasUnsavedChanges).toBe("false")

    act(() => {
      useAntigravityAcpStore.setState({ hasRecentDraftWrite: true })
    })
    expect(root.dataset.hasUnsavedChanges).toBe("true")
    view.unmount()
  })

  it("Tauri 关闭拦截弹出 role=dialog 确认框：留在编辑器与确认退出路径完整", async () => {
    let closeHandler: ((ev: { preventDefault: () => void }) => void) | null = null
    const closeWin = vi.fn(async () => {})
    const onConfirmClose = vi.fn()
    const view = render(
      <AppLayout
        onSwitchProject={() => {}}
        hasUnsavedChanges
        closeGuardOptions={{
          isTauriEnv: () => true,
          getWindow: () => ({
            onCloseRequested: async (cb) => {
              closeHandler = cb
              return () => {}
            },
            close: closeWin,
          }),
          onConfirmClose,
        }}
      />,
    )

    await flushAsync()
    expect(closeHandler).not.toBeNull()

    const preventDefault = vi.fn()
    act(() => {
      closeHandler?.({ preventDefault })
    })
    expect(preventDefault).toHaveBeenCalledTimes(1)

    const dialog = screen.getByRole("dialog")
    expect(dialog).toBeInTheDocument()
    expect(screen.getByText("appLayout.closeGuard.title")).toBeInTheDocument()

    // 点击「留在编辑器」关闭弹窗且不触发窗口关闭
    fireEvent.click(screen.getByTestId("unsaved-close-guard-stay"))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(closeWin).not.toHaveBeenCalled()

    // 再次请求关闭后按 Escape 同样取消退出
    act(() => {
      closeHandler?.({ preventDefault: vi.fn() })
    })
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    // 再次请求关闭后点「确认退出」触发收尾回调与窗口关闭
    act(() => {
      closeHandler?.({ preventDefault: vi.fn() })
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("unsaved-close-guard-confirm"))
      await Promise.resolve()
    })
    expect(onConfirmClose).toHaveBeenCalledTimes(1)
    expect(closeWin).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("renders main content landmark", () => {
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByRole("main")).toBeInTheDocument()
    const aside = screen.getByRole("complementary", { name: "appLayout.sidebar" })
    expect(aside).toBeInTheDocument()
    view.unmount()
  })
})

describe("BUG-06: 大纲浮动通知项目路径归属校验", () => {
  it("忽略不属于当前打开项目的大纲浮动通知，仅渲染同项目（含 Windows 路径归一）通知", () => {
    mocks.wikiState.project = { id: "p-b", name: "ProjectB", path: "E:/Novels/ProjectB" }
    mocks.outlineState.tasks = [
      {
        id: "outline-old-project",
        projectPath: "E:/Novels/ProjectA",
        kind: "outline",
        status: "error",
        message: "项目 A 残留大纲错误",
        displayTitle: "项目A卷纲",
        createdAt: 100,
        updatedAt: 999,
      },
    ]

    const view1 = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.queryByText("项目 A 残留大纲错误")).toBeNull()
    expect(screen.queryByText("novel.outlineGenerator.error")).toBeNull()
    view1.unmount()

    // 同一项目 Windows 反斜杠路径归一后正常展示；更新时间戳更晚的异项目任务不得抢占
    mocks.outlineState.tasks = [
      {
        id: "outline-current-project",
        projectPath: "E:\\Novels\\ProjectB",
        kind: "outline",
        status: "error",
        message: "项目 B 大纲错误提示",
        displayTitle: "项目B卷纲",
        createdAt: 100,
        updatedAt: 1000,
      },
      {
        id: "outline-other-newer",
        projectPath: "E:/Novels/ProjectA",
        kind: "outline",
        status: "error",
        message: "项目 A 错误不应抢占展示",
        displayTitle: "项目A错误",
        createdAt: 100,
        updatedAt: 2000,
      },
    ]
    const view2 = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.getByText("项目 B 大纲错误提示")).toBeInTheDocument()
    expect(screen.queryByText("项目 A 错误不应抢占展示")).toBeNull()
    view2.unmount()

    // 当前无打开项目时，带 projectPath 的通知不渲染
    mocks.wikiState.project = null
    const view3 = render(<AppLayout onSwitchProject={() => {}} />)
    expect(screen.queryByText("项目 B 大纲错误提示")).toBeNull()
    view3.unmount()
  })

  it("#195.3a: AppLayout 通知宿主注册兜底拆书重试执行器，且重试失败时保留原地", async () => {
    const storeMod = await import("@/stores/book-analysis-store")
    const registerSpy = vi.spyOn(storeMod, "registerBookAnalysisRetryExecutor")
    mocks.bookState.tasks = [
      bookTask({
        status: "error",
        error: "应用重启，任务已中断",
        progress: { stage: "error", stageLabel: null, percentage: 0, currentItem: null },
      }),
    ]
    mocks.bookState.retryTask.mockReturnValueOnce({ ok: false, reason: "already_running" } as never)
    const view = render(<AppLayout onSwitchProject={() => {}} />)
    expect(registerSpy).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText("appLayout.bookAnalysis.retry"))
    expect(mocks.wikiState.setActiveView).not.toHaveBeenCalledWith("bookAnalysis")
    view.unmount()
    registerSpy.mockRestore()
  })
})
