// @vitest-environment jsdom
/**
 * W4D4 coverage campaign — IconSidebar 全口径 100%。
 * 所有 store / 外部依赖均 vi.mock（可写 state），Tooltip 用简单包裹 mock，
 * 参考 src/App.spec.tsx 的 vi.hoisted 模式。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { act, cleanup } from "@testing-library/react"
import {
  render,
  screen,
  fireEvent,
  waitFor,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import { IconSidebar } from "./icon-sidebar"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => {
  const wikiState: {
    activeView: string
    setActiveView: ReturnType<typeof vi.fn>
    setSearchPanelOpen: ReturnType<typeof vi.fn>
    selectedFile: string | null
    setSelectedFile: ReturnType<typeof vi.fn>
    theme: string
    setTheme: ReturnType<typeof vi.fn>
  } = {
    activeView: "wiki",
    setActiveView: vi.fn(),
    setSearchPanelOpen: vi.fn(),
    selectedFile: null,
    setSelectedFile: vi.fn(),
    theme: "system",
    setTheme: vi.fn(),
  }
  const reviewState: {
    items: Array<{ resolved: boolean }>
    novelReviewEntries: Array<{ resolved: boolean }>
  } = {
    items: [],
    novelReviewEntries: [],
  }
  return {
    wikiState,
    reviewState,
    t: vi.fn((key: string) => key),
    saveTheme: vi.fn(async () => {}),
    applyTheme: vi.fn(),
    onToggleSidebar: vi.fn(),
    onOpenSidebar: vi.fn(),
    onSwitchProject: vi.fn(),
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
        (selector: (s: typeof mocks.wikiState) => unknown) => selector(mocks.wikiState),
        { getState: () => mocks.wikiState },
      ),
    
  }
})

vi.mock("@/stores/review-store", () => ({
  useReviewStore: Object.assign(
    (selector: (s: typeof mocks.reviewState) => unknown) => selector(mocks.reviewState),
    { getState: () => mocks.reviewState },
  ),
}))

vi.mock("@/lib/project-store", () => ({
  saveTheme: mocks.saveTheme,
}))

vi.mock("@/lib/theme-utils", () => ({
  applyTheme: mocks.applyTheme,
}))



function renderSidebar(opts?: {
  withToggle?: boolean
  withOpenSidebar?: boolean
}): ReturnType<typeof render> {
  return render(
    <IconSidebar
      onToggleSidebar={opts?.withToggle === false ? undefined : mocks.onToggleSidebar}
      onOpenSidebar={opts?.withOpenSidebar === false ? undefined : mocks.onOpenSidebar}
      onSwitchProject={mocks.onSwitchProject}
    />,
  )
}

/** 行内文案即按钮文本：行按钮含图标+文字+徽标，取其最近 button 祖先。
 * 图标行（回收站/封面/翻译/同人）无文本，回退到 title 定位。 */
function buttonForTooltip(text: string): HTMLButtonElement {
  const els = [...screen.queryAllByText(text), ...screen.queryAllByTitle(text)]
  for (const el of els) {
    const btn = el.closest("button")
    if (btn) return btn as HTMLButtonElement
  }
  throw new Error(`button not found for tooltip: ${text}`)
}

async function clickTooltip(text: string): Promise<void> {
  fireEvent.click(buttonForTooltip(text))
  await waitFor(() => {
    expect(mocks.wikiState.setActiveView).toHaveBeenCalled()
  })
}

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  setupDomGlobals()
  vi.clearAllMocks()
  // 既有全分组交互用例显式切到高级模式 + 全展开；默认作家模式由下方 S3-PR1 专项用例覆盖。
  localStorage.setItem("niko-buddy-nav-mode", "advanced")
  localStorage.setItem("niko-buddy-nav-collapsed-groups", JSON.stringify([]))
  mocks.wikiState.activeView = "wiki"
  mocks.wikiState.selectedFile = null
  mocks.wikiState.theme = "system"
  mocks.reviewState.items = []
  mocks.reviewState.novelReviewEntries = []
})

describe("IconSidebar", () => {
  it("渲染全部核心导航项、搜索、回收站、主题、设置与切换项目按钮", () => {
    renderSidebar()
    const labels = [
      "novel.nav.wiki",
      "novel.nav.sources",
      "novel.nav.graph",
      "novel.nav.soul",
      "novel.nav.dismantling",
      "novel.nav.reviewCenter",
      "novel.nav.antigravityAcp",
      "novel.nav.backupExport",
      "novel.nav.search",
      "nav.trash",
      "novel.nav.settings",
      "nav.switchProject",
    ]
    for (const label of labels) {
      // 图标行按钮（回收站）无文本，用 title 兼配
      const els = [...screen.queryAllByText(label), ...screen.queryAllByTitle(label)]
      expect(els.length, label).toBeGreaterThan(0)
    }
    // 共享 6 主题选择器按钮
    expect(screen.getByTestId("sidebar-theme-picker")).toBeInTheDocument()
  })

  it("wiki 视图点击：选中文件不在 wiki/chapters/ 时清空选中", async () => {
    mocks.wikiState.selectedFile = "/p/wiki/entities/dpao.md"
    renderSidebar()
    await clickTooltip("novel.nav.wiki")
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith(null)
    expect(mocks.wikiState.setSearchPanelOpen).toHaveBeenCalledWith(false)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")
  })

  it("wiki 视图点击：选中文件在 wiki/chapters/ 时保留", async () => {
    mocks.wikiState.selectedFile = "/p/wiki/chapters/ch1.md"
    renderSidebar()
    await clickTooltip("novel.nav.wiki")
    expect(mocks.wikiState.setSelectedFile).not.toHaveBeenCalled()
  })

  it("wiki 视图点击：无选中文件时不清空", async () => {
    renderSidebar()
    await clickTooltip("novel.nav.wiki")
    expect(mocks.wikiState.setSelectedFile).not.toHaveBeenCalled()
  })

  it("sources 视图点击：选中文件不在 wiki/outlines/ 时清空选中（含反斜杠归一化）", async () => {
    mocks.wikiState.selectedFile = "C:\\p\\wiki\\entities\\dpao.md"
    renderSidebar()
    await clickTooltip("novel.nav.sources")
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith(null)
  })

  it("sources 视图点击：选中文件在 wiki/outlines/ 时保留", async () => {
    mocks.wikiState.selectedFile = "/p/wiki/outlines/o1.md"
    renderSidebar()
    await clickTooltip("novel.nav.sources")
    expect(mocks.wikiState.setSelectedFile).not.toHaveBeenCalled()
  })

  it("sources 视图点击：无选中文件时不清空", async () => {
    renderSidebar()
    await clickTooltip("novel.nav.sources")
    expect(mocks.wikiState.setSelectedFile).not.toHaveBeenCalled()
  })

  it("其余视图点击（graph/soul/dismantling/reviewCenter/antigravityAcp）只切视图", async () => {
    for (const view of ["graph", "soul", "bookAnalysis", "reviewCenter", "antigravityAcp"]) {
      mocks.wikiState.selectedFile = "/p/wiki/entities/x.md"
      renderSidebar()
      await clickTooltip(`novel.nav.${view === "bookAnalysis" ? "dismantling" : view}`)
      expect(mocks.wikiState.setSelectedFile).not.toHaveBeenCalled()
      expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith(view)
      cleanup()
      vi.clearAllMocks()
    }
  })

  it("搜索点击：关闭搜索面板并切到 search 视图", async () => {
    renderSidebar()
    await clickTooltip("novel.nav.search")
    expect(mocks.wikiState.setSearchPanelOpen).toHaveBeenCalledWith(false)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("search")
  })

  it("回收站点击：切视图并调用 onOpenSidebar", async () => {
    renderSidebar()
    await clickTooltip("nav.trash")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("trash")
    expect(mocks.onOpenSidebar).toHaveBeenCalledTimes(1)
  })

  it("回收站点击：未提供 onOpenSidebar 时可选链跳过", async () => {
    renderSidebar({ withOpenSidebar: false })
    await clickTooltip("nav.trash")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("trash")
  })

  it("设置点击：关闭搜索面板并切到 settings", async () => {
    renderSidebar()
    await clickTooltip("novel.nav.settings")
    expect(mocks.wikiState.setSearchPanelOpen).toHaveBeenCalledWith(false)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("settings")
  })

  it("切换项目点击：关闭搜索面板并调用 onSwitchProject", async () => {
    renderSidebar()
    fireEvent.click(buttonForTooltip("nav.switchProject"))
    expect(mocks.wikiState.setSearchPanelOpen).toHaveBeenCalledWith(false)
    expect(mocks.onSwitchProject).toHaveBeenCalledTimes(1)
  })

  it("logo 点击触发 onToggleSidebar；未提供时不崩溃", () => {
    const { rerender } = renderSidebar()
    const logo = screen.getByTitle("iconSidebar.toggleSidebar")
    fireEvent.click(logo)
    expect(mocks.onToggleSidebar).toHaveBeenCalledTimes(1)

    rerender(
      <IconSidebar
        onToggleSidebar={undefined}
        onOpenSidebar={undefined}
        onSwitchProject={mocks.onSwitchProject}
      />,
    )
    const logo2 = screen.getByTitle("iconSidebar.toggleSidebar")
    expect(() => fireEvent.click(logo2)).not.toThrow()
  })

  it("共享 6 主题选色弹层：展开后可直选全部 6 主题并持久化与应用", async () => {
    renderSidebar()
    const targets = ["system", "paper-ink", "light", "dark", "deep-blue", "eye-care"] as const
    for (const next of targets) {
      fireEvent.click(screen.getByTestId("sidebar-theme-picker"))
      const option = await screen.findByTestId(`theme-option-${next}`)
      fireEvent.click(option)
      expect(mocks.wikiState.setTheme).toHaveBeenCalledWith(next)
      expect(mocks.saveTheme).toHaveBeenCalledWith(next)
      expect(mocks.applyTheme).toHaveBeenCalledWith(next)
      vi.clearAllMocks()
    }
  })

  it("未知主题回落默认图标且选色弹层仍可切换回 system", async () => {
    mocks.wikiState.theme = "solar"
    renderSidebar()
    fireEvent.click(screen.getByTestId("sidebar-theme-picker"))
    fireEvent.click(await screen.findByTestId("theme-option-system"))
    expect(mocks.wikiState.setTheme).toHaveBeenCalledWith("system")
    expect(mocks.saveTheme).toHaveBeenCalledWith("system")
  })

  it("当前视图高亮（activeView 匹配 qm-selected）", () => {
    mocks.wikiState.activeView = "search"
    renderSidebar()
    const searchBtn = buttonForTooltip("novel.nav.search")
    expect(String(searchBtn.className)).toContain("qm-selected")
    const wikiBtn = buttonForTooltip("novel.nav.wiki")
    expect(String(wikiBtn.className)).toContain("qm-hover")
  })

  it("reviewCenter 徽标：pending=1 显示计数徽标", async () => {
    mocks.reviewState.items = [{ resolved: false }]
    renderSidebar()
    const btn = buttonForTooltip("novel.nav.reviewCenter")
    const badge = btn.querySelector('[data-testid="nav-badge"]')
    expect(badge?.textContent).toBe("1")
    fireEvent.click(btn)
    await waitFor(() => {
      expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("reviewCenter")
    })
  })

  it("reviewCenter 徽标：pending>99 显示 99+", () => {
    mocks.reviewState.items = Array.from({ length: 150 }, () => ({ resolved: false }))
    renderSidebar()
    const btn = buttonForTooltip("novel.nav.reviewCenter")
    expect(btn.querySelector('[data-testid="nav-badge"]')?.textContent).toBe("99+")
  })

  it("pending=1 时显示徽标", () => {
    mocks.reviewState.items = [{ resolved: true }, { resolved: false }]
    // pending = 1 → 仍有徽标
    renderSidebar()
    const btn = buttonForTooltip("novel.nav.reviewCenter")
    expect(btn.querySelector('[data-testid="nav-badge"]')?.textContent).toBe("1")
  })

  it("全部 resolved → 无徽标", () => {
    mocks.reviewState.items = [{ resolved: true }, { resolved: true }]
    renderSidebar()
    const btn = buttonForTooltip("novel.nav.reviewCenter")
    expect(btn.querySelector('[data-testid="nav-badge"]')).toBeNull()
  })

  it("activeView=settings/trash 时对应按钮高亮", () => {
    mocks.wikiState.activeView = "settings"
    const { rerender } = renderSidebar()
    expect(String(buttonForTooltip("novel.nav.settings").className)).toContain("qm-selected")

    mocks.wikiState.activeView = "trash"
    rerender(
      <IconSidebar
        onToggleSidebar={mocks.onToggleSidebar}
        onOpenSidebar={mocks.onOpenSidebar}
        onSwitchProject={mocks.onSwitchProject}
      />,
    )
    expect(String(buttonForTooltip("nav.trash").className)).toContain("qm-selected")
  })

  it("六组分组展示：13 核心侧栏导航项按作者工作顺序归属齐全且无冗余 secondary 抽屉", () => {
    renderSidebar()
    const groupKeys = ["novel.nav.groupSi", "novel.nav.groupMa", "novel.nav.groupReview", "novel.nav.groupShen", "novel.nav.groupTools", "novel.nav.groupMaint"]
    for (const key of groupKeys) {
      expect(screen.getByText(key)).toBeTruthy()
    }
    const html = document.body.innerHTML
    for (let i = 1; i < groupKeys.length; i++) {
      expect(html.indexOf(groupKeys[i - 1])).toBeLessThan(html.indexOf(groupKeys[i]))
    }
    // 13 项侧栏核心视图首刷全部可见，不再需要 More 抽屉
    const primaryViews = [
      "workbench",
      "director",
      "bookAnalysis",
      "wiki",
      "reviewCenter",
      "sources",
      "graph",
      "foreshadowingMap",
      "stateLedger",
      "soul",
      "canonEditor",
      "antigravityAcp",
      "backupExport",
    ]
    for (const v of primaryViews) {
      expect(document.querySelector(`[data-view="${v}"]`), v).toBeTruthy()
    }
    for (const g of ["si", "ma", "review", "shen", "tools", "maint"]) {
      expect(document.querySelector(`[data-testid="nav-more-${g}"]`)).toBeNull()
    }
    // 分组内容归属
    expect(document.querySelector('[data-nav-group="si"] [data-view="director"]')).toBeTruthy()
    expect(document.querySelector('[data-nav-group="ma"] [data-view="wiki"]')).toBeTruthy()
    expect(document.querySelector('[data-nav-group="review"] [data-view="reviewCenter"]')).toBeTruthy()
    expect(document.querySelector('[data-nav-group="shen"] [data-view="canonEditor"]')).toBeTruthy()
    expect(document.querySelector('[data-nav-group="tools"] [data-view="antigravityAcp"]')).toBeTruthy()
    expect(document.querySelector('[data-nav-group="maint"] [data-view="backupExport"]')).toBeTruthy()
    // 组头条目数（3 / 1 / 1 / 6 / 1 / 1 = 13）
    expect(document.querySelector('[data-nav-group="si"] button[aria-expanded]')?.textContent).toContain("3")
    expect(document.querySelector('[data-nav-group="ma"] button[aria-expanded]')?.textContent).toContain("1")
    expect(document.querySelector('[data-nav-group="review"] button[aria-expanded]')?.textContent).toContain("1")
    expect(document.querySelector('[data-nav-group="shen"] button[aria-expanded]')?.textContent).toContain("6")
    expect(document.querySelector('[data-nav-group="tools"] button[aria-expanded]')?.textContent).toContain("1")
    expect(document.querySelector('[data-nav-group="maint"] button[aria-expanded]')?.textContent).toContain("1")
  })

  it("首刷构思组默认收起：点开展开再收起（含 localStorage 持久化）", () => {
    window.localStorage.removeItem("niko-buddy-nav-collapsed-groups")
    renderSidebar()
    const header = document.querySelector('[data-nav-group="si"] button[aria-expanded]') as HTMLButtonElement
    expect(header.getAttribute("aria-expanded")).toBe("false")
    expect(document.querySelector('[data-nav-group="si"] [data-view="director"]')).toBeNull()

    fireEvent.click(header)
    expect(header.getAttribute("aria-expanded")).toBe("true")
    expect(document.querySelector('[data-nav-group="si"] [data-view="director"]')).toBeTruthy()
    expect(JSON.parse(window.localStorage.getItem("niko-buddy-nav-collapsed-groups") ?? "[]")).toEqual([
      "shen",
      "tools",
      "maint",
    ])

    fireEvent.click(header)
    expect(header.getAttribute("aria-expanded")).toBe("false")
    expect(document.querySelector('[data-nav-group="si"] [data-view="director"]')).toBeNull()
  })

  it("当前视图所在组被折叠时自动展开（键盘/外部跳转不会落到看不见的高亮项）", () => {
    window.localStorage.setItem("niko-buddy-nav-collapsed-groups", JSON.stringify(["si"]))
    mocks.wikiState.activeView = "director"
    renderSidebar()
    expect(document.querySelector('[data-nav-group="si"] [data-view="director"]')).toBeTruthy()
    window.localStorage.removeItem("niko-buddy-nav-collapsed-groups")
  })

  it("localStorage 存储值非法时降级为全部展开（不崩溃）", () => {
    window.localStorage.setItem("niko-buddy-nav-collapsed-groups", "{not-json")
    expect(() => renderSidebar()).not.toThrow()
    expect(document.querySelector('[data-nav-group="si"] [data-view="director"]')).toBeTruthy()
    window.localStorage.removeItem("niko-buddy-nav-collapsed-groups")
  })

  it("无折叠偏好时：命中被折叠组内的核心视图自动展开该组", () => {
    window.localStorage.removeItem("niko-buddy-nav-collapsed-groups")
    mocks.wikiState.activeView = "canonEditor"
    renderSidebar()
    expect(document.querySelector('[data-nav-group="shen"] [data-view="canonEditor"]')).toBeTruthy()
    mocks.wikiState.activeView = "wiki"
    window.localStorage.removeItem("niko-buddy-nav-collapsed-groups")
  })

  it("reviewCenter 徽标：novelReviewEntries（保存前审稿）未解决也计入", () => {
    mocks.reviewState.items = []
    mocks.reviewState.novelReviewEntries = [{ resolved: false }, { resolved: true }, { resolved: false }]
    renderSidebar()
    expect(
      buttonForTooltip("novel.nav.reviewCenter").querySelector('[data-testid="nav-badge"]')?.textContent,
    ).toBe("2")
  })

  it("reviewCenter 徽标：六维 items 与 novelReviewEntries 两个来源相加", () => {
    mocks.reviewState.items = [{ resolved: false }]
    mocks.reviewState.novelReviewEntries = [{ resolved: false }]
    renderSidebar()
    expect(
      buttonForTooltip("novel.nav.reviewCenter").querySelector('[data-testid="nav-badge"]')?.textContent,
    ).toBe("2")
  })

  it("底部工具入口：封面 Prompt 工作台弹窗可打开，无端口的翻译/同人死弹窗已下架（P1-02）", async () => {
    renderSidebar()
    const entry = document.querySelector('[data-cover-workbench-entry="true"]') as HTMLButtonElement
    expect(entry).toBeTruthy()
    expect(document.querySelector('[data-translation-workbench-entry="true"]')).toBeNull()
    expect(document.querySelector('[data-fanfic-merge-entry="true"]')).toBeNull()
    fireEvent.click(entry)
    expect(await screen.findByText("novel.coverWorkbench.title")).toBeTruthy()
  })
})

describe("作家模式 / 高级模式 视图分层（S3-PR1）", () => {
  it("默认首刷为作家模式：仅露出 6 项核心入口并可一键切换高级模式", () => {
    localStorage.clear()
    mocks.wikiState.activeView = "wiki"
    renderSidebar()

    const coreButtons = document.querySelectorAll('[data-writer-core="true"]')
    expect(coreButtons).toHaveLength(6)
    expect(document.querySelectorAll("[data-nav-group]")).toHaveLength(0)

    for (const view of ["director", "wiki", "sources", "reviewCenter", "antigravityAcp", "backupExport"]) {
      expect(document.querySelector(`[data-view="${view}"]`), view).toBeTruthy()
    }
    expect(document.querySelector('[data-view="workbench"]')).toBeNull()
    expect(document.querySelector('[data-view="diagnosticsCenter"]')).toBeNull()

    const toggle = screen.getByTestId("nav-mode-toggle")
    expect(toggle.getAttribute("aria-pressed")).toBe("false")

    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-pressed")).toBe("true")
    expect(localStorage.getItem("niko-buddy-nav-mode")).toBe("advanced")
    expect(document.querySelectorAll("[data-nav-group]")).toHaveLength(6)

    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-pressed")).toBe("false")
    expect(localStorage.getItem("niko-buddy-nav-mode")).toBe("writer")
    expect(document.querySelectorAll("[data-nav-group]")).toHaveLength(0)
  })

  it("作家模式下若程序切到工作室视图，侧栏补齐当前高亮入口不丢失位置感", () => {
    localStorage.clear()
    mocks.wikiState.activeView = "canonEditor"
    renderSidebar()
    expect(document.querySelector('[data-view="canonEditor"]')).toBeTruthy()
    mocks.wikiState.activeView = "wiki"
  })

  it("外部触发 nav-mode-change 事件与重挂载后同步保持持久化模式", async () => {
    const { writeNavExperienceMode } = await import("./nav-items")
    localStorage.clear()
    mocks.wikiState.activeView = "wiki"
    const first = renderSidebar()
    expect(document.querySelectorAll('[data-writer-core="true"]')).toHaveLength(6)

    act(() => {
      writeNavExperienceMode("advanced")
    })
    expect(screen.getByTestId("nav-mode-toggle").getAttribute("aria-pressed")).toBe("true")
    expect(document.querySelectorAll("[data-nav-group]")).toHaveLength(6)

    first.unmount()
    renderSidebar()
    expect(screen.getByTestId("nav-mode-toggle").getAttribute("aria-pressed")).toBe("true")
    expect(document.querySelectorAll("[data-nav-group]")).toHaveLength(6)

    act(() => {
      writeNavExperienceMode("writer")
    })
    expect(document.querySelectorAll('[data-writer-core="true"]')).toHaveLength(6)
  })

  it("P1-1：作家模式提供「创作工作室」折叠抽屉，2 步直达工作台与 6 大核心工作室", () => {
    localStorage.clear()
    mocks.wikiState.activeView = "wiki"
    renderSidebar()

    const drawerToggle = screen.getByTestId("writer-studios-drawer-toggle")
    expect(drawerToggle.getAttribute("aria-expanded")).toBe("false")
    expect(document.querySelector('[data-view="workbench"]')).toBeNull()

    // 第 1 步：展开「创作工作室」抽屉
    fireEvent.click(drawerToggle)
    expect(drawerToggle.getAttribute("aria-expanded")).toBe("true")
    expect(localStorage.getItem("niko-buddy-writer-studios-open")).toBe("1")
    for (const view of [
      "workbench",
      "foreshadowingMap",
      "stateLedger",
      "soul",
      "canonEditor",
      "bookAnalysis",
      "graph",
    ]) {
      expect(document.querySelector(`[data-view="${view}"][data-writer-studio="true"]`), view).toBeTruthy()
    }

    // 第 2 步：点击直达目标工作室
    fireEvent.click(document.querySelector('[data-view="foreshadowingMap"]')!)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("foreshadowingMap")
  })
})
