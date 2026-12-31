// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { render, screen, fireEvent, setupDomGlobals } from "@/test-helpers/component-test-utils"

let mockProject: { name: string; path?: string } | null = { name: "测试小说", path: "/proj-a" }
let mockNovelMode = true
const setActiveView = vi.fn()

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (sel: (s: unknown) => unknown) =>
    sel({
      project: mockProject,
      novelMode: mockNovelMode,
      setActiveView,
    }),
}))

import { WorkbenchView } from "./workbench-view"

setupDomGlobals()

describe("WorkbenchView 工作台总览", () => {
  beforeEach(() => {
    mockProject = { name: "测试小说", path: "/proj-a" }
    mockNovelMode = true
    setActiveView.mockClear()
  })
  afterEach(() => cleanup())

  it("渲染标题+分组+模块卡片", () => {
    render(<WorkbenchView />)
    expect(screen.getByTestId("workbench-view")).toBeTruthy()
    expect(screen.getByText((_, el) => el?.tagName === "P" && (el.textContent ?? "").includes("测试小说"))).toBeTruthy()
    // 分组标题(i18n key 透传)
    expect(screen.getByText("wb.group.production")).toBeTruthy()
    // 已实现模块卡
    expect(screen.getByText("wb.card.canonEditor")).toBeTruthy()
  })

  it("已实现模块卡点击切到对应 activeView", () => {
    render(<WorkbenchView />)
    const card = screen.getByText("wb.card.canonEditor").closest("button")!
    expect(card.getAttribute("data-workbench-card")).toBe("canonEditor")
    fireEvent.click(card)
    expect(setActiveView).toHaveBeenCalledWith("canonEditor")
  })

  it("全部模块均已实现：无 disabled 占位卡、无即将上线徽标（WaveC 毕业后计划表已清空）", () => {
    render(<WorkbenchView />)
    expect(screen.queryAllByText("wb.planned")).toHaveLength(0)
    // 抽查备份与导出卡片已是可用态
    const card = screen.getByText("wb.card.backup").closest("button")!
    expect(card.disabled).toBe(false)
  })

  it("批次三·12：顶部下一步推荐，有书时首推继续写", () => {
    render(<WorkbenchView />)
    const next = screen.getByTestId("workbench-next-steps")
    const first = next.querySelector("[data-next-step]") as HTMLButtonElement
    expect(first.getAttribute("data-next-step")).toBe("wiki")
    fireEvent.click(first)
    expect(setActiveView).toHaveBeenCalledWith("wiki")
  })

  it("批次三·12：最近使用 chip 点击回调 onOpen（传回该视图 id）", () => {
    localStorage.setItem("niko-buddy-recent-views", JSON.stringify(["reviewCenter", "wiki"]))
    try {
      render(<WorkbenchView />)
      const chips = [...screen.getByTestId("workbench-recent").querySelectorAll("[data-recent-view]")] as HTMLElement[]
      expect(chips.map((c) => c.getAttribute("data-recent-view"))).toEqual(["reviewCenter", "wiki"])
      setActiveView.mockClear()
      fireEvent.click(chips[0])
      expect(setActiveView).toHaveBeenCalledWith("reviewCenter")
      fireEvent.click(chips[1])
      expect(setActiveView).toHaveBeenLastCalledWith("wiki")
    } finally {
      localStorage.removeItem("niko-buddy-recent-views")
    }
  })

  it("批次三·12：最近使用按存储顺序列出，空时不渲染", () => {
    localStorage.removeItem("niko-buddy-recent-views")
    const { unmount } = render(<WorkbenchView />)
    expect(screen.queryByTestId("workbench-recent")).toBeNull()
    unmount()
    localStorage.setItem("niko-buddy-recent-views", JSON.stringify(["reviewCenter", "wiki"]))
    render(<WorkbenchView />)
    const chips = [...screen.getByTestId("workbench-recent").querySelectorAll("[data-recent-view]")].map((el) => el.getAttribute("data-recent-view"))
    expect(chips).toEqual(["reviewCenter", "wiki"])
    localStorage.removeItem("niko-buddy-recent-views")
  })

  it("16 核心视图收敛：不再暴露已下线的开发者诊断视图（dev 分组与 liveExecution 卡片均移除）", () => {
    render(<WorkbenchView />)
    expect(screen.queryByTestId("workbench-dev-views")).toBeNull()
    expect(document.querySelector('[data-workbench-card="moduleHeatmap"]')).toBeNull()
    expect(document.querySelector('[data-workbench-card="pipelineMotion"]')).toBeNull()
    expect(document.querySelector('[data-workbench-card="liveExecution"]')).toBeNull()
  })

  it("无项目时显示提示", () => {
    mockProject = null
    render(<WorkbenchView />)
    expect(screen.getByText((_, el) => el?.tagName === "P" && (el.textContent ?? "").includes("wb.noProject"))).toBeTruthy()
  })

  it("16 核心视图收敛：workBench 暴露 canonEditor、sources 与 antigravityAcp 卡片", () => {
    render(<WorkbenchView />)
    const acpCard = document.querySelector('[data-workbench-card="antigravityAcp"]') as HTMLButtonElement
    expect(acpCard).toBeTruthy()
    fireEvent.click(acpCard)
    expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")
    const canonCard = document.querySelector('[data-workbench-card="canonEditor"]') as HTMLButtonElement
    const sourcesCard = document.querySelector('[data-workbench-card="sources"]') as HTMLButtonElement
    expect(canonCard).toBeTruthy()
    expect(sourcesCard).toBeTruthy()
    fireEvent.click(canonCard)
    expect(setActiveView).toHaveBeenCalledWith("canonEditor")
    fireEvent.click(sourcesCard)
    expect(setActiveView).toHaveBeenCalledWith("sources")
  })

  it("REV2-033：MODULE_CARDS 注册 foreshadowingMap 卡片并点击切至伏笔脉络视图", () => {
    render(<WorkbenchView />)
    const card = document.querySelector('[data-workbench-card="foreshadowingMap"]') as HTMLButtonElement | null
    expect(card).toBeTruthy()
    expect(card?.disabled).toBe(false)
    fireEvent.click(card!)
    expect(setActiveView).toHaveBeenCalledWith("foreshadowingMap")
  })

  it("MODULE_CARDS 注册核心工坊卡片并支持点击跳转", () => {
    render(<WorkbenchView />)
    const studioViews = [
      "director",
      "stateLedger",
      "foreshadowingMap",
      "graph",
      "bookAnalysis",
      "reviewCenter",
    ] as const
    for (const view of studioViews) {
      const card = document.querySelector(`[data-workbench-card="${view}"]`) as HTMLButtonElement | null
      expect(card).toBeTruthy()
      expect(card?.disabled).toBe(false)
      fireEvent.click(card!)
      expect(setActiveView).toHaveBeenCalledWith(view)
    }
  })

  it("Issue #153: 回收站卡片使用有效的 nav.trash i18n key（非缺失的 novel.nav.trash）", () => {
    render(<WorkbenchView />)
    const trashCard = document.querySelector('[data-workbench-card="trash"]') as HTMLButtonElement | null
    expect(trashCard).toBeTruthy()
    expect(trashCard?.textContent).toContain("nav.trash")
    expect(trashCard?.textContent).not.toContain("novel.nav.trash")
    fireEvent.click(trashCard!)
    expect(setActiveView).toHaveBeenCalledWith("trash")
  })

  it("#209-10: remounts ProductionCockpitView via key={projectPath} when switching projects", async () => {
    const { rerender } = render(<WorkbenchView />)
    fireEvent.click(screen.getByTestId("workbench-tab-production-cockpit"))
    const firstCockpit = await screen.findByTestId("production-cockpit-view")

    mockProject = { name: "第二本小说", path: "/proj-b" }
    rerender(<WorkbenchView />)
    const secondCockpit = await screen.findByTestId("production-cockpit-view")
    expect(secondCockpit).not.toBe(firstCockpit)
  })
})
