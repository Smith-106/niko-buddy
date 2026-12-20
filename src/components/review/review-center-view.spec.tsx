// @vitest-environment jsdom
/**
 * W4E5 coverage campaign — ReviewCenterView 全口径 100%（原 SSR spec 无法覆盖 ReviewStartButton）。
 * jsdom + vi.mock：wiki-store 可写 state、ReviewView/DashboardView 渲染占位、
 * readFile / startSixDimensionReviewRun mock。断言对照源码实现。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import {
  act,
  fireEvent,
  render,
  screen,
  setupDomGlobals,
  waitFor,
} from "@/test-helpers/component-test-utils"
import { ReviewCenterView } from "./review-center-view"
import { subscribeSidebarExpand } from "@/components/layout/sidebar-breakpoint"
import type { ReactNode } from "react"
import zhLocale from "@/i18n/zh.json"
import enLocale from "@/i18n/en.json"

function lookupLocale(locale: unknown, key: string): string | undefined {
  let o: unknown = locale
  for (const p of key.split(".")) {
    if (o == null || typeof o !== "object") return undefined
    o = (o as Record<string, unknown>)[p]
  }
  return typeof o === "string" ? o : undefined
}

function lookupZhLocale(key: string): string | undefined {
  return lookupLocale(zhLocale, key)
}

interface ReviewRunLike {
  running?: boolean
  error?: string
  results?: unknown[]
  dimensionProgress?: string
  dimensionResults?: Record<string, { score?: number; issues: unknown[] }>
}

const mocks = vi.hoisted(() => {
  const state: {
    selectedReviewDimension: string | null
    novelMode: boolean
    project: { id: string; name: string; path: string } | null
    selectedReviewFilePath: string
    reviewRun: ReviewRunLike | null
  } = {
    selectedReviewDimension: "thrill",
    novelMode: true,
    project: { id: "p1", name: "Book", path: "/p" },
    selectedReviewFilePath: "/p/wiki/ch1.md",
    reviewRun: null,
  }
  return {
    state,
    t: vi.fn((key: string) => lookupZhLocale(key) ?? key),
    readFile: vi.fn(async (): Promise<string> => "# 正文"),
    startSixDimensionReviewRun: vi.fn(async () => {}),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: {
    type: "3rdParty",
    init: vi.fn(),
  },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state),
    
  }
})

vi.mock("./review-view", () => ({
  ReviewView: (props: {
    title?: string
    emptyMessage?: string
    characterOnly?: boolean
    dimensionKey?: string
  }) => (
    <div
      data-review-view="true"
      data-title={props.title ?? ""}
      data-empty={props.emptyMessage ?? ""}
      data-character-only={props.characterOnly ? "true" : "false"}
      data-dimension-key={props.dimensionKey ?? ""}
    />
  ),
}))

vi.mock("@/components/dashboard/dashboard-view", () => ({
  DashboardView: ({ headerActions }: { headerActions?: ReactNode }) => (
    <div data-dashboard-view="true">{headerActions}</div>
  ),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: mocks.readFile,
    
  }
})

vi.mock("@/lib/novel/review/start-six-dimension-review-run", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review/start-six-dimension-review-run")>()
  return {
    ...actual,
      startSixDimensionReviewRun: mocks.startSixDimensionReviewRun,
    
  }
})

// F-010: storyboard 子面板的三个可视化视图用占位 mock（入口逻辑测试不测内部渲染）
vi.mock("@/components/novel/corkboard-view", () => ({
  CorkboardView: () => <div data-storyboard-placeholder="corkboard" />,
}))
vi.mock("@/components/novel/plotgrid-view", () => ({
  PlotgridView: () => <div data-storyboard-placeholder="plotgrid" />,
}))
vi.mock("@/components/novel/timeline-view", () => ({
  TimelineView: () => <div data-storyboard-placeholder="timeline" />,
}))

// F8: craft 子面板三视图占位 mock（入口/tab 逻辑测试不测内部渲染；wish-drive 走独立 spec 测真实装配/校验）
vi.mock("@/components/novel/craft/arc-workbench", () => ({
  ArcWorkbench: () => <div data-craft-placeholder="arc-workbench" />,
}))
vi.mock("@/components/novel/craft/thrill-dashboard", () => ({
  // TASK-008：记录传入的 sixDimScores，供「分数透传」断言（旧版忽略 props，第三处零消费不可见）
  ThrillDashboard: (props: { sixDimScores?: Record<string, number> }) => (
    <div
      data-craft-placeholder="thrill-dashboard"
      data-six-dim={props.sixDimScores ? JSON.stringify(props.sixDimScores) : ""}
    />
  ),
}))
vi.mock("@/components/novel/craft/technique-panel", () => ({
  TechniquePanel: () => <div data-craft-placeholder="technique-panel" />,
}))
vi.mock("@/components/novel/wish-drive", () => ({
  WishDrive: () => <div data-craft-placeholder="wish-drive" />,
}))
vi.mock("@/components/novel/book-optimization-panel", () => ({
  BookOptimizationPanel: () => <div data-testid="book-optimization-panel-placeholder" />,
}))
vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    queryCanonBatch: vi.fn(async () => ({ results: [[]], max_revision: 0 })),
  }
})

// TASK-008：六维雷达走 thrill-echarts 的懒加载导出（测试里换成占位，断言分数逐维透传）
vi.mock("@/components/novel/craft/thrill-echarts", () => ({
  SixDimRadarChart: (props: { scores: Record<string, number> }) => (
    <div data-radar-chart="true" data-radar-scores={JSON.stringify(props.scores)} />
  ),
}))

function resetState(): void {
  mocks.state.selectedReviewDimension = "thrill"
  mocks.state.novelMode = true
  mocks.state.project = { id: "p1", name: "Book", path: "/p" }
  mocks.state.selectedReviewFilePath = "/p/wiki/ch1.md"
  mocks.state.reviewRun = null
  mocks.readFile.mockResolvedValue("# 正文")
  mocks.startSixDimensionReviewRun.mockResolvedValue(undefined)
}

beforeEach(() => {
  vi.clearAllMocks()
  resetState()
  setupDomGlobals()
})

afterEach(() => {
  cleanup()
})

describe("ReviewCenterView — 路由", () => {
  it("ai-review → 无维度 key 的原生 ReviewView", () => {
    mocks.state.selectedReviewDimension = "ai-review"
    render(<ReviewCenterView />)
    const view = document.querySelector("[data-review-view]") as HTMLElement
    expect(view.getAttribute("data-dimension-key")).toBe("")
    expect(view.getAttribute("data-title")).toBe("")
  })

  it("character-report → 角色命中报告视图（characterOnly）", () => {
    mocks.state.selectedReviewDimension = "character-report"
    render(<ReviewCenterView />)
    const view = document.querySelector("[data-review-view]") as HTMLElement
    expect(view.getAttribute("data-title")).toBe("角色命中报告")
    expect(view.getAttribute("data-empty")).toBe("暂无角色命中报告，请先运行 AI 审稿。")
    expect(view.getAttribute("data-character-only")).toBe("true")
  })

  it("无 selectedReviewDimension → DashboardView + ReviewStartButton", () => {
    mocks.state.selectedReviewDimension = null
    render(<ReviewCenterView />)
    expect(document.querySelector("[data-dashboard-view]") as HTMLElement).toBeTruthy()
    expect(screen.getByRole("button", { name: "开始审稿" })).toBeTruthy()
  })

  it("novelMode=false → DashboardView", () => {
    mocks.state.novelMode = false
    render(<ReviewCenterView />)
    expect(document.querySelector("[data-dashboard-view]") as HTMLElement).toBeTruthy()
  })

  it("非六维 key（未知字符串）→ DashboardView", () => {
    mocks.state.selectedReviewDimension = "bogus-tab"
    render(<ReviewCenterView />)
    expect(document.querySelector("[data-dashboard-view]") as HTMLElement).toBeTruthy()
  })

  it("六维 key → ReviewView 携带 dimensionKey 与 title", () => {
    mocks.state.selectedReviewDimension = "thrill"
    render(<ReviewCenterView />)
    const view = document.querySelector("[data-review-view]") as HTMLElement
    expect(view.getAttribute("data-dimension-key")).toBe("thrill")
    expect(view.getAttribute("data-title")).toBe("爽感密度")
    expect(view.getAttribute("data-empty")).toBe("暂无该维度审查结果")
  })

  it("每个六维 key 均通过 isSixReviewDimensionKey", () => {
    for (const key of ["thrill", "consistency", "pacing", "character", "continuity", "pull"]) {
      mocks.state.selectedReviewDimension = key
      const { unmount } = render(<ReviewCenterView />)
      expect(
        (document.querySelector("[data-review-view]") as HTMLElement).getAttribute("data-dimension-key"),
      ).toBe(key)
      unmount()
    }
  })
})

describe("ReviewStartButton — 可用性", () => {
  function renderDashboard(): void {
    mocks.state.selectedReviewDimension = null
  }

  it("无项目时禁用（title 由 selectedReviewFilePath 单独决定）", () => {
    mocks.state.project = null
    renderDashboard()
    render(<ReviewCenterView />)
    const btn = screen.getByRole("button", { name: "开始审稿" }) as HTMLButtonElement
    expect(btn.hasAttribute("disabled")).toBe(true)
    expect(btn.getAttribute("title")).toBeNull()
  })

  it("未选择审查文件时禁用并带提示 title", () => {
    mocks.state.selectedReviewFilePath = ""
    renderDashboard()
    render(<ReviewCenterView />)
    const btn = screen.getByRole("button", { name: "开始审稿" }) as HTMLButtonElement
    expect(btn.hasAttribute("disabled")).toBe(true)
    expect(btn.getAttribute("title")).toBe("请先在左侧选择审查章节")
  })

  it("审查进行中（reviewRun.running）→ 显示取消按钮（G4）", () => {
    mocks.state.reviewRun = { running: true }
    renderDashboard()
    render(<ReviewCenterView />)
    const btn = screen.getByRole("button", { name: "取消审查" }) as HTMLButtonElement
    expect(btn).toBeTruthy()
  })

  it("可审查时按钮可用、无提示 title", () => {
    renderDashboard()
    render(<ReviewCenterView />)
    const btn = screen.getByRole("button", { name: "开始审稿" }) as HTMLButtonElement
    expect(btn.hasAttribute("disabled")).toBe(false)
    expect(btn.getAttribute("title")).toBeNull()
  })

  it("reviewRun 为 null 时 isReviewing=false（?? 分支）", () => {
    renderDashboard()
    render(<ReviewCenterView />)
    expect(screen.getByRole("button", { name: "开始审稿" })).toBeTruthy()
  })
})

describe("ReviewStartButton — 启动审查", () => {
  function renderDashboard(): void {
    mocks.state.selectedReviewDimension = null
  }

  it("点击 → readFile → startSixDimensionReviewRun（fileContent/projectPath/selectedFile/t）", async () => {
    renderDashboard()
    render(<ReviewCenterView />)
    fireEvent.click(screen.getByRole("button", { name: "开始审稿" }))
    await waitFor(() => expect(mocks.readFile).toHaveBeenCalledWith("/p/wiki/ch1.md"))
    await waitFor(() =>
      expect(mocks.startSixDimensionReviewRun).toHaveBeenCalledWith({
        fileContent: "# 正文",
        projectPath: "/p",
        selectedFile: "/p/wiki/ch1.md",
        t: expect.any(Function),
      }),
    )
  })

  it("readFile 失败 → console.error + 用户可见失败提示（不调 startSixDimensionReviewRun）", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.readFile.mockRejectedValue(new Error("read-boom"))
    renderDashboard()
    render(<ReviewCenterView />)
    fireEvent.click(screen.getByRole("button", { name: "开始审稿" }))
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith("[ReviewCenterView] Failed to read chapter for review:", expect.any(Error)))
    expect(mocks.startSixDimensionReviewRun).not.toHaveBeenCalled()
    // 旧实现只 console.error：点「开始审查」界面无任何反应（静默失败）
    const alert = await screen.findByTestId("review-start-error")
    expect(alert.getAttribute("role")).toBe("alert")
    expect(alert.textContent).toContain("读取章节失败，未开始审查")
    expect(alert.textContent).toContain("read-boom")
    errorSpy.mockRestore()
  })

  it("重试成功后失败提示被清除", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.readFile.mockRejectedValueOnce(new Error("read-boom"))
    renderDashboard()
    render(<ReviewCenterView />)
    fireEvent.click(screen.getByRole("button", { name: "开始审稿" }))
    await screen.findByTestId("review-start-error")
    mocks.readFile.mockResolvedValue("# 正文")
    fireEvent.click(screen.getByRole("button", { name: "开始审稿" }))
    await waitFor(() => expect(mocks.startSixDimensionReviewRun).toHaveBeenCalled())
    expect(screen.queryByTestId("review-start-error")).toBeNull()
    errorSpy.mockRestore()
  })

  it("无项目时点击不触发读取（守卫返回）", async () => {
    mocks.state.project = null
    renderDashboard()
    render(<ReviewCenterView />)
    const btn = screen.getByRole("button", { name: "开始审稿" }) as HTMLButtonElement
    fireEvent.click(btn)
    await act(async () => {})
    expect(mocks.readFile).not.toHaveBeenCalled()
  })

  it("审查进行中时点击取消按钮不触发读取（守卫返回）", async () => {
    mocks.state.reviewRun = { running: true }
    renderDashboard()
    render(<ReviewCenterView />)
    const btn = screen.getByRole("button", { name: "取消审查" }) as HTMLButtonElement
    fireEvent.click(btn)
    await act(async () => {})
    expect(mocks.readFile).not.toHaveBeenCalled()
  })

  it("批次二·9：审查中显示进度状态行", () => {
    mocks.state.reviewRun = { running: true, dimensionProgress: "2/6" }
    renderDashboard()
    render(<ReviewCenterView />)
    expect(screen.getByTestId("review-run-status").textContent).toContain("2/6")
  })

  it("批次二·9：审查失败（reviewRun.error）可见并提示重试", () => {
    mocks.state.reviewRun = { running: false, error: "llm-down", results: [] }
    renderDashboard()
    render(<ReviewCenterView />)
    const alert = screen.getByTestId("review-start-error")
    expect(alert.textContent).toContain("llm-down")
    expect(alert.textContent).toContain("重试")
  })

  it("复核 B2：六维审稿完成（results 为空、dimensionResults 有问题）显示条数", () => {
    mocks.state.reviewRun = {
      running: false,
      results: [],
      dimensionResults: { consistency: { issues: [{}, {}] }, pacing: { issues: [] } },
    }
    renderDashboard()
    render(<ReviewCenterView />)
    expect(screen.getByTestId("review-run-done").textContent).toContain("审稿完成")
    expect(mocks.t).toHaveBeenCalledWith("reviewCenter.reviewDone", expect.objectContaining({ count: 2 }))
  })

  it("复核 B2：六维审稿完成且没有问题 → 显示「没有发现需要处理的问题」", () => {
    mocks.state.reviewRun = { running: false, results: [], dimensionResults: { consistency: { issues: [] } } }
    renderDashboard()
    render(<ReviewCenterView />)
    expect(screen.getByTestId("review-run-done").textContent).toContain("没有发现需要处理的问题")
  })

  it("批次二·9：未选章节时给出可见提示", () => {
    mocks.state.selectedReviewFilePath = ""
    renderDashboard()
    render(<ReviewCenterView />)
    expect(screen.getByTestId("review-start-hint").textContent).toContain("请先在左侧选择审查章节")
  })
})

describe("ReviewCenterView — storyboard 子面板（F-010）", () => {
  it("默认隐藏：仅渲染 opt-in 悬浮按钮，不渲染子面板", () => {
    render(<ReviewCenterView />)
    expect(document.querySelector("[data-storyboard-toggle]")).toBeTruthy()
    expect(document.querySelector("[data-storyboard-panel]")).toBeNull()
  })

  it("点击顶栏分镜开关 → 打开子面板并默认显示 corkboard tab，顶栏按钮保持可见且 aria-expanded=true", async () => {
    render(<ReviewCenterView />)
    const toggle = document.querySelector("[data-storyboard-toggle]") as HTMLElement
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(toggle)
    expect(document.querySelector("[data-storyboard-panel]")).toBeTruthy()
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    await waitFor(() =>
      expect(document.querySelector('[data-storyboard-placeholder="corkboard"]')).toBeTruthy(),
    )
    // 面板打开时底层内容仍在（DashboardView 路由不受影响）
  })

  it("tab 切换：plotgrid / timeline 占位渲染", async () => {
    render(<ReviewCenterView />)
    fireEvent.click(document.querySelector("[data-storyboard-toggle]") as HTMLElement)
    fireEvent.click(document.querySelector('[data-storyboard-tab="plotgrid"]') as HTMLElement)
    await waitFor(() =>
      expect(document.querySelector('[data-storyboard-placeholder="plotgrid"]')).toBeTruthy(),
    )
    fireEvent.click(document.querySelector('[data-storyboard-tab="timeline"]') as HTMLElement)
    await waitFor(() =>
      expect(document.querySelector('[data-storyboard-placeholder="timeline"]')).toBeTruthy(),
    )
  })

  it("关闭子面板 → 面板消失、悬浮按钮恢复", async () => {
    render(<ReviewCenterView />)
    fireEvent.click(document.querySelector("[data-storyboard-toggle]") as HTMLElement)
    expect(document.querySelector("[data-storyboard-panel]")).toBeTruthy()
    fireEvent.click(document.querySelector("[data-storyboard-close]") as HTMLElement)
    expect(document.querySelector("[data-storyboard-panel]")).toBeNull()
    expect(document.querySelector("[data-storyboard-toggle]")).toBeTruthy()
  })


describe("ReviewCenterView — craft 子面板（F-06/F-07/F-08 + F8 wish-drive）", () => {
  it("默认隐藏：仅渲染 opt-in 悬浮按钮，不渲染子面板", () => {
    render(<ReviewCenterView />)
    expect(document.querySelector("[data-craft-toggle]")).toBeTruthy()
    expect(document.querySelector("[data-craft-panel]")).toBeNull()
  })

  it("点击顶栏技法开关 → 打开子面板并默认显示 arc-workbench tab，顶栏按钮 aria-expanded=true", async () => {
    render(<ReviewCenterView />)
    const toggle = document.querySelector("[data-craft-toggle]") as HTMLElement
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(toggle)
    expect(document.querySelector("[data-craft-panel]")).toBeTruthy()
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    await waitFor(() =>
      expect(document.querySelector('[data-craft-placeholder="arc-workbench"]')).toBeTruthy(),
    )
  })

  it("tab 切换：thrill-dashboard / technique-panel / wish-drive 占位渲染", async () => {
    render(<ReviewCenterView />)
    fireEvent.click(document.querySelector("[data-craft-toggle]") as HTMLElement)
    fireEvent.click(document.querySelector('[data-craft-tab="thrill-dashboard"]') as HTMLElement)
    await waitFor(() =>
      expect(document.querySelector('[data-craft-placeholder="thrill-dashboard"]')).toBeTruthy(),
    )
    fireEvent.click(document.querySelector('[data-craft-tab="technique-panel"]') as HTMLElement)
    await waitFor(() =>
      expect(document.querySelector('[data-craft-placeholder="technique-panel"]')).toBeTruthy(),
    )
    // F8: wish-drive 卡文引导 tab 可达（数据源懒取失败→空态由 WishDrive 真实组件 spec 覆盖，此处只断言入口可达）
    fireEvent.click(document.querySelector('[data-craft-tab="wish-drive"]') as HTMLElement)
    await waitFor(() =>
      expect(document.querySelector('[data-craft-placeholder="wish-drive"]')).toBeTruthy(),
    )
  })

  it("F10-3：craft tab 标签走 i18n（reviewCenter.craftTabs.*），悬浮按钮走 craftToggle", async () => {
    render(<ReviewCenterView />)
    expect(document.querySelector("[data-craft-toggle]" )).toBeTruthy()
    fireEvent.click(document.querySelector("[data-craft-toggle]") as HTMLElement)
    const tabText = (key: string) =>
      (document.querySelector(`[data-craft-tab="${key}"]`) as HTMLElement | null)?.textContent
    expect(tabText("arc-workbench")).toBe("弧光工作台")
    expect(tabText("thrill-dashboard")).toBe("爽点仪表盘")
    expect(tabText("technique-panel")).toBe("技法面板")
    expect(tabText("wish-drive")).toBe("卡文引导")
  })

  it("F11-3：同文件硬编码收敛（characterEmptyHint/selectChapterFirst 走 i18n，中英成对）", async () => {
    // 组件侧：character-report 分支 emptyMessage 取自 key（mock t 回 zh 值），非字面硬编码。
    mocks.state.selectedReviewDimension = "character-report"
    render(<ReviewCenterView />)
    expect(document.querySelector("[data-review-view]")?.getAttribute("data-empty")).toBe(
      lookupZhLocale("reviewCenter.characterEmptyHint"),
    )
    mocks.state.selectedReviewDimension = "thrill"
    // 双语成对：在位、非空、中英不等、无交叉污染（en 无 CJK、zh 无 stage-journal 代号残留）。
    for (const key of ["reviewCenter.characterEmptyHint", "reviewCenter.selectChapterFirst"]) {
      const zh = lookupLocale(zhLocale, key)
      const en = lookupLocale(enLocale, key)
      expect(zh).toBeTruthy()
      expect(en).toBeTruthy()
      expect(en).not.toBe(zh)
      expect(en).not.toMatch(/[\u4e00-\u9fff]/)
    }
    expect(lookupLocale(zhLocale, "novel.settings.stageJournalEnabled")).toBe("任务书缓存")
    expect(lookupLocale(enLocale, "novel.settings.stageJournalEnabled")).toBe("Task-brief cache")
  })

  it("关闭子面板 → 面板消失、悬浮按钮恢复", async () => {
    render(<ReviewCenterView />)
    fireEvent.click(document.querySelector("[data-craft-toggle]") as HTMLElement)
    expect(document.querySelector("[data-craft-panel]")).toBeTruthy()
    fireEvent.click(document.querySelector("[data-craft-close]") as HTMLElement)
    expect(document.querySelector("[data-craft-panel]")).toBeNull()
    expect(document.querySelector("[data-craft-toggle]")).toBeTruthy()
  })
})

describe("projectWishDriveProfile（F8 wish-drive 数据源投影）", () => {
  it("空边集 → null（WishDrive 空态，不拦其余 tab）", async () => {
    const { projectWishDriveProfile } = await import("./review-center-view")
    expect(projectWishDriveProfile([])).toBeNull()
    expect(projectWishDriveProfile([{ edge_kind: "world_fact", predicate: "x", target_id: "y" }])).toBeNull()
  })

  it("motivation/arc 边 → 投影 wish/motive/arcStage（fail-open 只读映射）", async () => {
    const { projectWishDriveProfile } = await import("./review-center-view")
    const p = projectWishDriveProfile([
      { edge_kind: "motivation", predicate: "找到失踪的妹妹。为此不惜一切。", target_id: "林晚" },
      { edge_kind: "motivation", predicate: "偿还童年亏欠", target_id: "林晚" },
      { edge_kind: "arc", predicate: "commitment", target_id: "林晚" },
    ])
    expect(p).not.toBeNull()
    expect(p!.entityId).toBe("canon:protagonist")
    // wish 取 motivation 边 predicate 首句（。切分）
    expect(p!.wish).toEqual(["找到失踪的妹妹", "偿还童年亏欠"])
    // motive 取 target_id 去重
    expect(p!.motive).toEqual(["林晚"])
    // arc 边 predicate 经 isArcStage 兜底（commitment 为 U-04 合法值）
    expect(p!.arcStage).toBe("commitment")
    expect(p!.wmaAction).toEqual([])
  })

  it("arc 脏值 → arcStage null（arc_stage_invalid 门拦下，不带病进入引导流）", async () => {
    const { projectWishDriveProfile } = await import("./review-center-view")
    const p = projectWishDriveProfile([
      { edge_kind: "motivation", predicate: "活下去", target_id: "无名" },
      { edge_kind: "arc", predicate: "not_a_stage", target_id: "无名" },
    ])
    expect(p).not.toBeNull()
    expect(p!.arcStage).toBeNull()
  })
})

  it("六维维度视图下同样可打开子面板（入口与路由正交）", async () => {
    mocks.state.selectedReviewDimension = "thrill"
    render(<ReviewCenterView />)
    expect(document.querySelector("[data-review-view]")).toBeTruthy()
    fireEvent.click(document.querySelector("[data-storyboard-toggle]") as HTMLElement)
    await waitFor(() =>
      expect(document.querySelector('[data-storyboard-placeholder="corkboard"]')).toBeTruthy(),
    )
    expect(document.querySelector("[data-review-view]")).toBeTruthy()
  })
})

describe("ReviewCenterView — 顶部审校概览条（第 6 块）", () => {
  it("常驻渲染：标题 + 当前分区分组（六维 thrill 走 dimension 键）", () => {
    mocks.state.selectedReviewDimension = "thrill"
    render(<ReviewCenterView />)
    const strip = screen.getByTestId("review-center-summary-strip")
    expect(strip.getAttribute("aria-label")).toBe(lookupZhLocale("reviewCenter.summaryStrip"))
    expect(strip.textContent).toContain(lookupZhLocale("reviewCenter.title"))
    expect(strip.textContent).toContain(lookupZhLocale("reviewCenter.dimension.thrill"))
  })

  it("分区分组跟随路由：ai-review / character-report / 空维度回仪表盘", () => {
    mocks.state.selectedReviewDimension = "ai-review"
    const { unmount } = render(<ReviewCenterView />)
    expect(screen.getByTestId("review-center-summary-strip").textContent).toContain(
      lookupZhLocale("reviewCenter.aiReview"),
    )
    unmount()
    mocks.state.selectedReviewDimension = "character-report"
    render(<ReviewCenterView />)
    expect(screen.getByTestId("review-center-summary-strip").textContent).toContain(
      lookupZhLocale("reviewCenter.characterHitReport"),
    )
    cleanup()
    mocks.state.selectedReviewDimension = null
    render(<ReviewCenterView />)
    expect(screen.getByTestId("review-center-summary-strip").textContent).toContain(
      lookupZhLocale("dashboard.title"),
    )
  })

  it("互斥抽屉与 Escape 关闭：点分镜后切技法自动关闭分镜，按 Escape 关闭抽屉并归还焦点", async () => {
    mocks.state.selectedReviewDimension = null
    render(<ReviewCenterView />)
    const storyboardBtn = screen.getByTestId("review-center-summary-storyboard")
    const craftBtn = screen.getByTestId("review-center-summary-craft")
    fireEvent.click(storyboardBtn)
    await waitFor(() => expect(document.querySelector("[data-storyboard-panel]")).toBeTruthy())
    expect(storyboardBtn.getAttribute("aria-expanded")).toBe("true")
    expect(craftBtn.getAttribute("aria-expanded")).toBe("false")
    // 切到技法抽屉 → 分镜抽屉互斥关闭
    fireEvent.click(craftBtn)
    await waitFor(() => expect(document.querySelector("[data-craft-panel]")).toBeTruthy())
    expect(document.querySelector("[data-storyboard-panel]")).toBeNull()
    expect(craftBtn.getAttribute("aria-expanded")).toBe("true")
    expect(storyboardBtn.getAttribute("aria-expanded")).toBe("false")
    // 按 Escape 关闭并归还焦点到 craft 触发按钮
    fireEvent.keyDown(window, { key: "Escape" })
    expect(document.querySelector("[data-craft-panel]")).toBeNull()
    expect(document.activeElement).toBe(craftBtn)
  })
})

describe("ReviewCenterView — TASK-036 增补缺口", () => {
  it("六维分数透传雷达块：有限分数逐维透传，非有限跳过（75-76/91-115）", async () => {
    mocks.state.reviewRun = {
      running: false,
      dimensionResults: {
        thrill: { score: 7.5, issues: [] },
        pacing: { score: "bad" as unknown as number, issues: [] },
        character: { score: Number.NaN, issues: [] },
      },
    }
    render(<ReviewCenterView />)
    fireEvent.click(document.querySelector("[data-craft-toggle]") as HTMLElement)
    fireEvent.click(document.querySelector('[data-craft-tab="thrill-dashboard"]') as HTMLElement)
    // 懒加载雷达块渲染（含 Suspense 解析）
    const radar = await screen.findByTestId("review-center-six-dim-radar")
    expect(radar.getAttribute("data-six-dim-scores")).toContain("7.5")
    await waitFor(() => {
      expect(document.querySelector("[data-radar-chart]")).toBeTruthy()
    })
    expect(
      document.querySelector("[data-radar-chart]")?.getAttribute("data-radar-scores"),
    ).toContain("7.5")
    // thrill-dashboard 占位同步收到同一分数对象
    const dash = document.querySelector('[data-craft-placeholder="thrill-dashboard"]')
    expect(dash?.getAttribute("data-six-dim")).toContain("7.5")
    expect(dash?.getAttribute("data-six-dim")).not.toContain("NaN")
  })

  it("无有效六维分数 → 雷达块不渲染（derive 返回 undefined）", async () => {
    mocks.state.reviewRun = {
      running: false,
      dimensionResults: { thrill: { issues: [] } },
    }
    render(<ReviewCenterView />)
    fireEvent.click(document.querySelector("[data-craft-toggle]") as HTMLElement)
    fireEvent.click(document.querySelector('[data-craft-tab="thrill-dashboard"]') as HTMLElement)
    await waitFor(() =>
      expect(document.querySelector('[data-craft-placeholder="thrill-dashboard"]')).toBeTruthy(),
    )
    expect(document.querySelector('[data-testid="review-center-six-dim-radar"]')).toBeNull()
  })

  it("wish-drive 数据源成功映射（165-171）", async () => {
    const client = await import("@/lib/novel/canon")
    vi.mocked(client.queryCanonBatch).mockResolvedValueOnce({
      results: [
        [
          { edge_kind: "motivation", predicate: "活下去。加油", target_id: " 无名 " },
          { edge_kind: "arc", predicate: "not_a_stage", target_id: "x" },
        ],
      ],
      max_revision: 3,
    } as never)
    render(<ReviewCenterView />)
    fireEvent.click(document.querySelector("[data-craft-toggle]") as HTMLElement)
    fireEvent.click(document.querySelector('[data-craft-tab="wish-drive"]') as HTMLElement)
    await waitFor(() => expect(client.queryCanonBatch).toHaveBeenCalledWith("/p", [
      { edge_kinds: ["motivation", "arc"] },
    ]))
    await waitFor(() =>
      expect(document.querySelector('[data-craft-placeholder="wish-drive"]')).toBeTruthy(),
    )
  })

  it("wish-drive 数据源失败 → 空数组兜底（175）", async () => {
    const client = await import("@/lib/novel/canon")
    vi.mocked(client.queryCanonBatch).mockRejectedValueOnce(new Error("canon-down"))
    render(<ReviewCenterView />)
    fireEvent.click(document.querySelector("[data-craft-toggle]") as HTMLElement)
    fireEvent.click(document.querySelector('[data-craft-tab="wish-drive"]') as HTMLElement)
    await waitFor(() => expect(client.queryCanonBatch).toHaveBeenCalled())
    await waitFor(() =>
      expect(document.querySelector('[data-craft-placeholder="wish-drive"]')).toBeTruthy(),
    )
  })

  it("style-radar tab 可达并挂载真实面板（363）", async () => {
    render(<ReviewCenterView />)
    fireEvent.click(document.querySelector("[data-craft-toggle]") as HTMLElement)
    fireEvent.click(document.querySelector('[data-craft-tab="style-radar"]') as HTMLElement)
    await waitFor(() => {
      expect(document.querySelector("[data-craft-panel]")?.textContent).toBeTruthy()
    })
  })
})

describe("projectWishDriveProfile — 单边集合（TASK-036 变异锚点）", () => {
  it("仅 motivation 边 → 非空（wish/motive 有值，arcStage null）", async () => {
    const { projectWishDriveProfile } = await import("./review-center-view")
    const p = projectWishDriveProfile([
      { edge_kind: "motivation", predicate: "活下去", target_id: "无名" },
    ])
    expect(p).not.toBeNull()
    expect(p!.wish).toEqual(["活下去"])
    expect(p!.arcStage).toBeNull()
  })

  it("仅 arc 边 → 非空（wish/motive 缺省，arcStage 生效）", async () => {
    const { projectWishDriveProfile } = await import("./review-center-view")
    const p = projectWishDriveProfile([
      { edge_kind: "arc", predicate: "commitment", target_id: "x" },
    ])
    expect(p).not.toBeNull()
    expect(p!.wish).toBeUndefined()
    expect(p!.arcStage).toBe("commitment")
  })
})

describe("ReviewCenterView — F8 wish-drive 懒取竞态守卫", () => {
  it("面板关闭后才返回的 batch 结果被丢弃（wishEdges 不落地，重开面板重新懒取）", async () => {
    const { queryCanonBatch } = await import("@/lib/novel/canon")
    const qb = vi.mocked(queryCanonBatch)
    type BatchRes = Awaited<ReturnType<typeof queryCanonBatch>>
    let resolveBatch!: (value: BatchRes) => void
    const deferred = new Promise<BatchRes>((resolve) => {
      resolveBatch = resolve
    })
    qb.mockImplementationOnce(() => deferred)

    render(<ReviewCenterView />)
    fireEvent.click(document.querySelector("[data-craft-toggle]") as HTMLElement)
    fireEvent.click(document.querySelector('[data-craft-tab="wish-drive"]') as HTMLElement)
    await waitFor(() => expect(qb).toHaveBeenCalledTimes(1))

    // 关闭面板 → effect cleanup 置 cancelled=true
    fireEvent.click(document.querySelector("[data-craft-close]") as HTMLElement)
    // 关闭之后 Promise 才 resolve：cancelled 守卫必须丢弃结果
    await act(async () => {
      resolveBatch({
        results: [[{ edge_kind: "motivation", predicate: "复仇", target_id: "敌手" }]],
        max_revision: 1,
      } as BatchRes)
    })

    // 重开面板：wishEdges 仍为 null → 必须重新懒取（若守卫缺失，旧结果已填 → 不再取）
    fireEvent.click(document.querySelector("[data-craft-toggle]") as HTMLElement)
    fireEvent.click(document.querySelector('[data-craft-tab="wish-drive"]') as HTMLElement)
    await waitFor(() => expect(qb).toHaveBeenCalledTimes(2))
    expect(document.querySelector('[data-craft-placeholder="wish-drive"]')).toBeTruthy()
  })
})

describe("ReviewCenterView — REV2-059 共享断点展开信号与共享懒加载雷达", () => {
  it("窄屏整书优化模式点击展开侧栏按钮触发类型化 subscribeSidebarExpand 信号（不派发旧全局 DOM 事件）", async () => {
    const prevInnerWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true, writable: true })
    const onTypedExpand = vi.fn()
    const onLegacyDomEvent = vi.fn()
    const unsubscribe = subscribeSidebarExpand(onTypedExpand)
    window.addEventListener("niko-expand-sidebar", onLegacyDomEvent)
    try {
      mocks.state.selectedReviewDimension = "book-optimization"
      render(<ReviewCenterView />)
      await screen.findByTestId("book-optimization-panel-placeholder")
      const btn = screen.getByTestId("review-center-expand-sidebar")
      fireEvent.click(btn)
      expect(onTypedExpand).toHaveBeenCalledTimes(1)
      expect(onLegacyDomEvent).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      window.removeEventListener("niko-expand-sidebar", onLegacyDomEvent)
      Object.defineProperty(window, "innerWidth", { value: prevInnerWidth, configurable: true, writable: true })
    }
  })

  it("总览模式有有效六维分数时渲染共享 LazySixDimRadarChart", async () => {
    mocks.state.selectedReviewDimension = null
    mocks.state.reviewRun = {
      running: false,
      dimensionResults: {
        thrill: { score: 8.5, issues: [] },
        pacing: { score: 7.0, issues: [] },
      },
    }
    render(<ReviewCenterView />)
    const card = screen.getByTestId("review-center-dashboard-six-dim-radar")
    expect(card.textContent).toContain("2 / 6")
    await waitFor(() => {
      expect(document.querySelector("[data-radar-chart]")).toBeTruthy()
    })
    expect(document.querySelector("[data-radar-chart]")?.getAttribute("data-radar-scores")).toContain("8.5")
  })
})
