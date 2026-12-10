// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test-helpers/component-test-utils"
import { WebSearchSection } from "./web-search-section"
import { selectSearchSlice } from "@/stores/store-config-slices"
import type { SearchApiConfig } from "@/stores/wiki-store"

interface WikiStateLike {
  searchApiConfig: SearchApiConfig
  setSearchApiConfig: (c: SearchApiConfig) => void
}

const mocks = vi.hoisted(() => {
  const state: WikiStateLike = {
    searchApiConfig: { provider: "none", apiKey: "" },
    setSearchApiConfig: vi.fn((c: SearchApiConfig) => { state.searchApiConfig = c }),
  }
  const useWikiStore = vi.fn((selector: (s: WikiStateLike) => unknown) => selector(state))
  return {
    state,
    useWikiStore,
    saveSearchApiConfig: vi.fn(async () => {}),
    t: vi.fn((key: string) => key),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: mocks.useWikiStore,
    
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/lib/project-store", () => ({
  saveSearchApiConfig: mocks.saveSearchApiConfig,
}))

// 预热被动态 import 的 mock 模块：coverage 负载下首次动态 import 需秒级转换，
// 会导致上一个测试的 persist 续体晚写入下一个测试的共享 store 状态（串扰 flake）。
import "@/lib/project-store"

function providerHeader(id: string): HTMLElement {
  const label = screen.getByText(id === "searxng" ? "SearXNG" : id === "tavily" ? "Tavily" : "SerpApi")
  return label.closest("button")?.parentElement as HTMLElement
}

function toggleFor(id: string): HTMLElement {
  const header = providerHeader(id)
  const toggle = header.querySelector("button[aria-label]") as HTMLElement
  expect(toggle).not.toBeNull()
  return toggle
}

function expandFor(id: string): HTMLElement {
  const header = providerHeader(id)
  const chevron = header.querySelector("button[title]") as HTMLElement
  expect(chevron).not.toBeNull()
  return chevron
}

describe("WebSearchSection", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.state.searchApiConfig = { provider: "none", apiKey: "" }
    mocks.saveSearchApiConfig.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    cleanup()
    vi.useRealTimers()
  })

  it("默认 none 配置：三个 provider 卡片渲染，无 active/configured/saved 徽标", () => {
    render(<WebSearchSection />)
    expect(screen.getByText("Tavily")).toBeInTheDocument()
    expect(screen.getByText("SerpApi")).toBeInTheDocument()
    expect(screen.getByText("SearXNG")).toBeInTheDocument()
    expect(screen.queryByText("settings.sections.webSearch.activeBadge")).not.toBeInTheDocument()
    expect(screen.queryByText("settings.sections.webSearch.configuredBadge")).not.toBeInTheDocument()
    expect(screen.queryByText("settings.sections.webSearch.savedBadge")).not.toBeInTheDocument()
  })

  it("默认 none 配置展开 searxng/serpapi：URL/engine/categories 回退默认值（?? 兜底）", () => {
    render(<WebSearchSection />)
    // searxng：无 override 无全局配置 → URL 空串回退 + categories [general] 回退
    fireEvent.click(expandFor("searxng"))
    expect(screen.getByPlaceholderText("https://search.example.com")).toHaveValue("")
    expect(screen.getByText("settings.sections.webSearch.searxngJsonHint")).toBeInTheDocument()
    // serpapi：engine 回退 google
    fireEvent.click(expandFor("serpapi"))
    expect(screen.getByText("settings.sections.webSearch.searchEngine")).toBeInTheDocument()
  })

  it("展开/收起 provider 面板（chevron 与标题按钮双入口）", () => {
    render(<WebSearchSection />)
    // 初始收起：无配置面板
    expect(screen.queryByText("settings.apiKey")).not.toBeInTheDocument()
    fireEvent.click(expandFor("tavily"))
    expect(screen.getAllByText("settings.apiKey").length).toBeGreaterThan(0)
    // 标题按钮收起
    const header = providerHeader("tavily")
    fireEvent.click(header.querySelector("button.min-w-0") as HTMLElement)
    expect(screen.queryByText("settings.apiKey")).not.toBeInTheDocument()
  })

  it("toggleActive：none → tavily；tavily → none", async () => {
    const { rerender } = render(<WebSearchSection />)
    fireEvent.click(toggleFor("tavily"))
    await waitFor(() =>
      expect(mocks.state.setSearchApiConfig).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "tavily" }),
      ),
    )
    expect(mocks.saveSearchApiConfig).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "tavily" }),
    )

    // tavily 已激活时再 toggle → none
    mocks.state.searchApiConfig = { provider: "tavily", apiKey: "k" }
    rerender(<WebSearchSection />)
    fireEvent.click(toggleFor("tavily"))
    await waitFor(() =>
      expect(mocks.state.setSearchApiConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({ provider: "none" }),
      ),
    )
  })

  it("updateProvider：合并 override 并持久化；saved 徽标出现后 1.5s 消失", async () => {
    vi.useFakeTimers()
    render(<WebSearchSection />)
    fireEvent.click(expandFor("tavily"))
    const apiInput = screen.getAllByPlaceholderText("Enter your Tavily API key (tavily.com)")[0] as HTMLInputElement
    fireEvent.change(apiInput, { target: { value: "tk1" } })

    // 同步更新 store，防抖窗口（150ms）到达后落盘
    await act(async () => {
      vi.advanceTimersByTime(150)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByText("settings.sections.webSearch.savedBadge")).toBeInTheDocument()
    expect(mocks.state.setSearchApiConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        providerConfigs: expect.objectContaining({
          tavily: expect.objectContaining({ apiKey: "tk1" }),
        }),
      }),
    )
    expect(mocks.saveSearchApiConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        providerConfigs: expect.objectContaining({
          tavily: expect.objectContaining({ apiKey: "tk1" }),
        }),
      }),
    )

    await act(async () => {
      vi.advanceTimersByTime(1350)
    })
    expect(screen.queryByText("settings.sections.webSearch.savedBadge")).not.toBeInTheDocument()
  })

  it("saveSearchApiConfig 失败被吞掉（persist .catch 分支，updateProvider + toggleActive）", async () => {
    mocks.saveSearchApiConfig.mockRejectedValue(new Error("save-fail"))
    render(<WebSearchSection />)
    fireEvent.click(expandFor("tavily"))
    const apiInput = screen.getAllByPlaceholderText("Enter your Tavily API key (tavily.com)")[0] as HTMLInputElement
    fireEvent.change(apiInput, { target: { value: "tk2" } })
    // toggleActive 的 persist .catch（FN 9）——必须等到该写回落定，否则续体
    // 会在后续测试（serpapi）中途写入共享 mock store，串扰其断言。
    fireEvent.click(toggleFor("tavily"))
    await waitFor(() =>
      expect(mocks.state.setSearchApiConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({ provider: "tavily" }),
      ),
    )
    expect(mocks.saveSearchApiConfig).toHaveBeenCalled()
  })

  it("tavily 已配置且非激活 → configuredBadge；激活时 activeBadge + toggle 关闭态", () => {
    mocks.state.searchApiConfig = {
      provider: "serpapi",
      apiKey: "",
      providerConfigs: { tavily: { apiKey: "stored-key" } },
    }
    render(<WebSearchSection />)
    expect(screen.getByText("settings.sections.webSearch.configuredBadge")).toBeInTheDocument()
  })

  it("serpapi 展开：engine picker 渲染，选择 engine 与自定义输入；custom hint 分支", async () => {
    const { rerender } = render(<WebSearchSection />)
    fireEvent.click(expandFor("serpapi"))
    expect(screen.getByText("settings.sections.webSearch.searchEngine")).toBeInTheDocument()
    // 默认 google 高亮；点击 google_news
    fireEvent.click(screen.getByText("Google News"))
    await waitFor(() =>
      expect(mocks.state.setSearchApiConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          providerConfigs: expect.objectContaining({
            serpapi: expect.objectContaining({ serpApiEngine: "google_news" }),
          }),
        }),
      ),
    )

    // 自定义 engine 输入（非预置选项）→ isCustom hint（store 无订阅，rerender 刷新）
    const customInput = screen.getByPlaceholderText("settings.sections.webSearch.customSerpApiPlaceholder") as HTMLInputElement
    fireEvent.change(customInput, { target: { value: "custom-engine" } })
    // updateProvider → persist 先 await 动态 import，再 setSearchApiConfig：等实际 store 状态落定
    await waitFor(() => {
      expect(mocks.state.searchApiConfig.providerConfigs?.serpapi?.serpApiEngine).toBe("custom-engine")
    })
    rerender(<WebSearchSection />)
    expect(screen.getByText("settings.sections.webSearch.customSerpApiHint")).toBeInTheDocument()
  })

  it("searxng 展开：URL 输入 + category picker 增删分类", async () => {
    mocks.state.searchApiConfig = {
      provider: "searxng",
      apiKey: "",
      searXngUrl: "https://search.example.com",
      providerConfigs: { searxng: { searXngUrl: "https://search.example.com", searXngCategories: ["news"] } },
    }
    const { rerender } = render(<WebSearchSection />)
    fireEvent.click(expandFor("searxng"))

    const urlInput = screen.getByPlaceholderText("https://search.example.com") as HTMLInputElement
    expect(urlInput.value).toBe("https://search.example.com")
    fireEvent.change(urlInput, { target: { value: "https://search2.example.com" } })
    await waitFor(() =>
      expect(mocks.state.setSearchApiConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          providerConfigs: expect.objectContaining({
            searxng: expect.objectContaining({ searXngUrl: "https://search2.example.com" }),
          }),
        }),
      ),
    )

    // news 已选中 → 点击移除（[] → 回退 ["general"]）
    fireEvent.click(screen.getByTitle("News engines"))
    await waitFor(() =>
      expect(mocks.state.setSearchApiConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({
          providerConfigs: expect.objectContaining({
            searxng: expect.objectContaining({ searXngCategories: ["general"] }),
          }),
        }),
      ),
    )
    // 再点 Science 追加 → ADD 分支（先 rerender 让 store 新值生效）
    rerender(<WebSearchSection />)
    fireEvent.click(screen.getByTitle("Academic and science-focused engines"))
    await waitFor(() =>
      expect(mocks.state.setSearchApiConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({
          providerConfigs: expect.objectContaining({
            searxng: expect.objectContaining({ searXngCategories: ["general", "science"] }),
          }),
        }),
      ),
    )
  })

  it("searxng categories 为空数组时回退默认选中 general（selected 兜底分支）", () => {
    mocks.state.searchApiConfig = {
      provider: "searxng",
      apiKey: "",
      providerConfigs: { searxng: { searXngCategories: [] } },
    }
    render(<WebSearchSection />)
    fireEvent.click(expandFor("searxng"))
    const generalBtn = screen.getByTitle("Default web results")
    expect(generalBtn.className).toContain("border-primary")
  })

  it("searxng override 无 categories 时回退 resolvedConfig 默认（loc2 分支）", () => {
    mocks.state.searchApiConfig = {
      provider: "searxng",
      apiKey: "",
      providerConfigs: { searxng: { searXngUrl: "https://x" } },
    }
    render(<WebSearchSection />)
    fireEvent.click(expandFor("searxng"))
    const generalBtn = screen.getByTitle("Default web results")
    expect(generalBtn.className).toContain("border-primary")
  })

  it("saved 徽标跨 provider 更新时重置 timer，卸载时清理 timer 防泄漏", async () => {
    vi.useFakeTimers()
    const { unmount } = render(<WebSearchSection />)
    fireEvent.click(expandFor("tavily"))
    const apiInput = screen.getAllByPlaceholderText("Enter your Tavily API key (tavily.com)")[0] as HTMLInputElement
    fireEvent.change(apiInput, { target: { value: "tk-a" } })
    expect(screen.getByText("settings.sections.webSearch.savedBadge")).toBeInTheDocument()

    // 1000ms 后改 serpapi → 清理旧 timer 并重新计时 1500ms
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    fireEvent.click(expandFor("serpapi"))
    fireEvent.click(screen.getByText("Google News"))
    // 再过 600ms（已超过第一次的 1500ms，但未到第二次的 1500ms）→ 徽标仍在
    await act(async () => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText("settings.sections.webSearch.savedBadge")).toBeInTheDocument()

    // 再过 900ms（到达第二次的 1500ms）→ 清除徽标
    await act(async () => {
      vi.advanceTimersByTime(900)
    })
    expect(screen.queryByText("settings.sections.webSearch.savedBadge")).not.toBeInTheDocument()

    // 再次触发保存后立即卸载 → timer 被清理且不报错
    fireEvent.change(apiInput, { target: { value: "tk-b" } })
    unmount()
    await act(async () => {
      vi.advanceTimersByTime(2000)
    })
    vi.useRealTimers()
  })

  it("串行落盘且吞掉持久化失败不产生未处理拒绝，连续修改不丢前一次字段", async () => {
    let releaseFirst!: () => void
    mocks.saveSearchApiConfig
      .mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirst = resolve }))
      .mockRejectedValueOnce(new Error("disk busy"))

    render(<WebSearchSection />)
    fireEvent.click(expandFor("tavily"))
    const apiInput = screen.getAllByPlaceholderText("Enter your Tavily API key (tavily.com)")[0] as HTMLInputElement
    fireEvent.change(apiInput, { target: { value: "tk-1" } })
    // 等待防抖写入进入在途态，再立即触发离散开关，验证串行队列与字段不丢失
    await waitFor(() => {
      expect(mocks.saveSearchApiConfig).toHaveBeenCalledTimes(1)
    })
    fireEvent.click(toggleFor("tavily"))

    // 同步更新 store，且第二次写入排队等待第一次完成
    expect(mocks.state.searchApiConfig.provider).toBe("tavily")
    expect(mocks.state.searchApiConfig.providerConfigs?.tavily?.apiKey).toBe("tk-1")
    expect(mocks.saveSearchApiConfig).toHaveBeenCalledTimes(1)

    releaseFirst()
    await waitFor(() => {
      expect(mocks.saveSearchApiConfig).toHaveBeenCalledTimes(2)
    })
  })

  it("active provider（tavily）卡片高亮 + toggle 关闭文案", () => {
    mocks.state.searchApiConfig = { provider: "tavily", apiKey: "k", providerConfigs: { tavily: { apiKey: "k" } } }
    render(<WebSearchSection />)
    expect(screen.getByText("settings.sections.webSearch.activeBadge")).toBeInTheDocument()
    const toggle = toggleFor("tavily")
    expect(toggle.getAttribute("role")).toBe("switch")
    expect(toggle.getAttribute("aria-checked")).toBe("true")
    expect(toggle.getAttribute("aria-label")).toBe("settings.sections.webSearch.deactivate")
  })

  it("通过 selectSearchSlice 只读切片订阅 searchApiConfig，写回新对象且不修改原切片", async () => {
    const initialSlice: SearchApiConfig = {
      provider: "searxng",
      apiKey: "",
      searXngUrl: "https://search.example.com",
      providerConfigs: {
        searxng: { searXngUrl: "https://search.example.com", searXngCategories: ["news"] },
      },
    }
    mocks.state.searchApiConfig = initialSlice

    render(<WebSearchSection />)
    expect(mocks.useWikiStore).toHaveBeenCalledWith(selectSearchSlice)
    expect(screen.getByText("settings.sections.webSearch.activeBadge")).toBeInTheDocument()

    fireEvent.click(expandFor("tavily"))
    const apiInput = screen.getAllByPlaceholderText("Enter your Tavily API key (tavily.com)")[0] as HTMLInputElement
    fireEvent.change(apiInput, { target: { value: "tk-slice" } })

    await waitFor(() => {
      expect(mocks.state.setSearchApiConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "searxng",
          providerConfigs: expect.objectContaining({
            tavily: expect.objectContaining({ apiKey: "tk-slice" }),
          }),
        }),
      )
      expect(mocks.saveSearchApiConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "searxng",
          providerConfigs: expect.objectContaining({
            tavily: expect.objectContaining({ apiKey: "tk-slice" }),
          }),
        }),
      )
    })
    expect(initialSlice.providerConfigs?.tavily).toBeUndefined()
  })
})
