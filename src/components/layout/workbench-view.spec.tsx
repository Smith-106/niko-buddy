// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { render, screen, fireEvent, setupDomGlobals } from "@/test-helpers/component-test-utils"

let mockProject: { name: string } | null = { name: "测试小说" }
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
    mockProject = { name: "测试小说" }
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
    expect(screen.getByText("wb.card.dataManager")).toBeTruthy()
  })

  it("已实现模块卡点击切到对应 activeView", () => {
    render(<WorkbenchView />)
    const card = screen.getByText("wb.card.dataManager").closest("button")!
    expect(card.getAttribute("data-workbench-card")).toBe("dataManager")
    fireEvent.click(card)
    expect(setActiveView).toHaveBeenCalledWith("dataManager")
  })

  it("全部模块均已实现：无 disabled 占位卡、无即将上线徽标（WaveC 毕业后计划表已清空）", () => {
    render(<WorkbenchView />)
    expect(screen.queryAllByText("wb.planned")).toHaveLength(0)
    // 抽查 WaveC 毕业的卡片已是可用态
    const card = screen.getByText("wb.card.exportCenter").closest("button")!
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

  it("批次三·12：开发视图收进折叠区，AI 实况卡片不再单列", () => {
    render(<WorkbenchView />)
    const dev = screen.getByTestId("workbench-dev-views")
    expect(dev.tagName).toBe("DETAILS")
    expect(dev.querySelector('[data-workbench-card="moduleHeatmap"]')).toBeTruthy()
    expect(dev.querySelector('[data-workbench-card="pipelineMotion"]')).toBeTruthy()
    expect(document.querySelector('[data-workbench-card="liveExecution"]')).toBeNull()
  })

  it("无项目时显示提示", () => {
    mockProject = null
    render(<WorkbenchView />)
    expect(screen.getByText((_, el) => el?.tagName === "P" && (el.textContent ?? "").includes("wb.noProject"))).toBeTruthy()
  })

  it("TASK-008 / TASK-W4-01：workBench 暴露 worldLibrary、knowledgeLibrary 与 marketRadar 卡片", () => {
    render(<WorkbenchView />)
    const radarCard = document.querySelector('[data-workbench-card="marketRadar"]') as HTMLButtonElement
    expect(radarCard).toBeTruthy()
    fireEvent.click(radarCard)
    expect(setActiveView).toHaveBeenCalledWith("marketRadar")
    const worldCard = document.querySelector('[data-workbench-card="worldLibrary"]') as HTMLButtonElement
    const knowledgeCard = document.querySelector('[data-workbench-card="knowledgeLibrary"]') as HTMLButtonElement
    expect(worldCard).toBeTruthy()
    expect(knowledgeCard).toBeTruthy()
    fireEvent.click(worldCard)
    expect(setActiveView).toHaveBeenCalledWith("worldLibrary")
    fireEvent.click(knowledgeCard)
    expect(setActiveView).toHaveBeenCalledWith("knowledgeLibrary")
  })

  it("REV2-033：MODULE_CARDS 注册 foreshadowingMap 卡片并点击切至伏笔脉络视图", () => {
    render(<WorkbenchView />)
    const card = document.querySelector('[data-workbench-card="foreshadowingMap"]') as HTMLButtonElement | null
    expect(card).toBeTruthy()
    expect(card?.disabled).toBe(false)
    fireEvent.click(card!)
    expect(setActiveView).toHaveBeenCalledWith("foreshadowingMap")
  })

  it("MODULE_CARDS 注册 6 项新增工坊卡片并支持点击跳转", () => {
    render(<WorkbenchView />)
    const studioViews = [
      "statusDashboard",
      "stateLedger",
      "sceneBeats",
      "revisionImpact",
      "storylineStudio",
      "storyChronicle",
    ] as const
    for (const view of studioViews) {
      const card = document.querySelector(`[data-workbench-card="${view}"]`) as HTMLButtonElement | null
      expect(card).toBeTruthy()
      expect(card?.disabled).toBe(false)
      fireEvent.click(card!)
      expect(setActiveView).toHaveBeenCalledWith(view)
    }
  })
})
