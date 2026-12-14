// @vitest-environment jsdom
/**
 * WritingPreferenceSection — Wave 1 收口 PR2 最小表单。
 * 人类可读标签 100%（零内部 key 前缀暴露）+ 列表/新增/删除闭环。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import {
  render,
  screen,
  fireEvent,
  waitFor,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import { WritingPreferenceSection } from "./writing-preference-section"
import type { UserPreference } from "@/lib/user-memory/types"
import zh from "@/i18n/zh.json"

function lookupZh(key: string): string | undefined {
  let o: unknown = zh
  for (const p of key.split(".")) {
    if (o == null || typeof o !== "object") return undefined
    o = (o as Record<string, unknown>)[p]
  }
  return typeof o === "string" ? o : undefined
}

const mocks = vi.hoisted(() => {
  const wikiState: {
    project: { id: string; path: string } | null
  } = {
    project: { id: "p1", path: "/p1" },
  }
  return {
    wikiState,
    t: vi.fn((key: string, opts?: { defaultValue?: string }) => lookupZh(key) ?? opts?.defaultValue ?? key),
    listPreferences: vi.fn(async (): Promise<UserPreference[]> => []),
    addPreferenceForProject: vi.fn(async () => ({}) as UserPreference),
    deletePreferenceForProject: vi.fn(async () => true),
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

vi.mock("@/lib/user-memory/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/user-memory/session")>()
  return {
    ...actual,
      listPreferences: mocks.listPreferences,
      addPreferenceForProject: mocks.addPreferenceForProject,
      deletePreferenceForProject: mocks.deletePreferenceForProject,
    
  }
})

beforeEach(() => {
  setupDomGlobals()
  vi.clearAllMocks()
  mocks.wikiState.project = { id: "p1", path: "/p1" }
  mocks.listPreferences.mockResolvedValue([])
})

afterEach(() => {
  cleanup()
})

describe("WritingPreferenceSection", () => {
  it("renders empty state with human-readable preset labels only", async () => {
    render(<WritingPreferenceSection />)
    expect(screen.getByText("写作偏好")).toBeInTheDocument()
    expect(screen.getByText("暂无写作偏好，添加一条开始个性化。")).toBeInTheDocument()
    // 零内部 key 前缀暴露：下拉选项全部是人类可读标签
    const options = screen.getAllByRole("option")
    const labels = options.map((o) => o.textContent)
    expect(labels).toContain("事实一致性权重")
    expect(labels).toContain("避用词")
    expect(labels.some((l) => l?.includes("dim:") || l?.includes("deai_boost:"))).toBe(false)
    expect(mocks.listPreferences).toHaveBeenCalledWith("/p1")
  })

  it("adds a preference via preset label mapping and refreshes the list", async () => {
    mocks.listPreferences
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "p1", key: "avoid_words", value: "仿佛、不禁", category: "vocabulary", label: "避用词", createdAt: "", updatedAt: "" },
      ])
    render(<WritingPreferenceSection />)
    await waitFor(() => expect(screen.getByText("暂无写作偏好，添加一条开始个性化。")).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText("偏好类型"), { target: { value: "avoid_words" } })
    fireEvent.change(screen.getByLabelText("取值"), { target: { value: "仿佛、不禁" } })
    fireEvent.click(screen.getByText("添加"))

    await waitFor(() => {
      expect(mocks.addPreferenceForProject).toHaveBeenCalledWith("/p1", {
        key: "avoid_words",
        value: "仿佛、不禁",
        category: "vocabulary",
        label: "避用词",
      })
    })
    await waitFor(() => expect(screen.getByText("仿佛、不禁")).toBeInTheDocument())
  })

  it("deletes a preference and refreshes the list", async () => {
    mocks.listPreferences
      .mockResolvedValueOnce([
        { id: "p1", key: "dim:facts", value: "0.3", category: "review", label: "事实一致性权重", createdAt: "", updatedAt: "" },
      ])
      .mockResolvedValueOnce([])
    render(<WritingPreferenceSection />)
    await waitFor(() => expect(screen.getByText("事实一致性权重")).toBeInTheDocument())

    fireEvent.click(screen.getByLabelText("删除"))
    await waitFor(() => {
      expect(mocks.deletePreferenceForProject).toHaveBeenCalledWith("/p1", "p1")
    })
    await waitFor(() => expect(screen.getByText("暂无写作偏好，添加一条开始个性化。")).toBeInTheDocument())
  })

  it("renders existing preferences with label and value", async () => {
    mocks.listPreferences.mockResolvedValue([
      { id: "p1", key: "deai_boost:词汇", value: "2.0", category: "vocabulary", label: "词汇增强系数", createdAt: "", updatedAt: "" },
    ])
    render(<WritingPreferenceSection />)
    await waitFor(() => expect(screen.getByText("词汇增强系数")).toBeInTheDocument())
    expect(screen.getByText("2.0")).toBeInTheDocument()
  })

  it("does not add when value is empty", async () => {
    render(<WritingPreferenceSection />)
    await waitFor(() => expect(screen.getByText("添加")).toBeInTheDocument())
    fireEvent.click(screen.getByText("添加"))
    expect(mocks.addPreferenceForProject).not.toHaveBeenCalled()
  })

  it("无项目：添加直接返回（projectPath 守卫）", async () => {
    mocks.wikiState.project = null
    render(<WritingPreferenceSection />)
    await waitFor(() => expect(screen.getByText("添加")).toBeInTheDocument())
    // 按钮在 value 非空时才可点，先输入再点击
    fireEvent.change(screen.getByLabelText("取值"), { target: { value: "0.3" } })
    fireEvent.click(screen.getByText("添加"))
    expect(mocks.addPreferenceForProject).not.toHaveBeenCalled()
  })

  it("项目切为 null 时清空 prefs 列表，不残留上一项目偏好", async () => {
    mocks.listPreferences.mockResolvedValue([
      { id: "p1", key: "deai_boost:词汇", value: "2.0", category: "vocabulary", label: "词汇增强系数", createdAt: "", updatedAt: "" },
    ])
    const { rerender } = render(<WritingPreferenceSection />)
    await waitFor(() => expect(screen.getAllByText("词汇增强系数").length).toBeGreaterThan(0))
    mocks.wikiState.project = null
    rerender(<WritingPreferenceSection />)
    await waitFor(() => expect(screen.getByText("暂无写作偏好，添加一条开始个性化。")).toBeInTheDocument())
    expect(screen.queryByRole("button", { name: "删除" })).not.toBeInTheDocument()
    expect(mocks.deletePreferenceForProject).not.toHaveBeenCalled()
  })

  it("跨项目切换竞态：丢弃旧项目晚到的 listPreferences 结果，并捕获读写异常", async () => {
    let resolveFirst!: (items: UserPreference[]) => void
    mocks.listPreferences
      .mockImplementationOnce(() => new Promise<UserPreference[]>((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce([
        { id: "p2", key: "avoid_words", value: "新项目词", category: "vocabulary", label: "避用词", createdAt: "", updatedAt: "" },
      ])

    const { rerender } = render(<WritingPreferenceSection />)
    mocks.wikiState.project = { id: "p2", path: "/p2" }
    rerender(<WritingPreferenceSection />)
    await waitFor(() => expect(screen.getByText("新项目词")).toBeInTheDocument())

    // 旧项目请求晚返回，绝不覆写新项目列表
    resolveFirst([
      { id: "p1", key: "avoid_words", value: "旧项目词", category: "vocabulary", label: "避用词", createdAt: "", updatedAt: "" },
    ])
    await Promise.resolve()
    expect(screen.getByText("新项目词")).toBeInTheDocument()
    expect(screen.queryByText("旧项目词")).not.toBeInTheDocument()

    // 新增与删除失败时均捕获并恢复按钮可用
    mocks.addPreferenceForProject.mockRejectedValueOnce(new Error("add failed"))
    fireEvent.change(screen.getByLabelText("取值"), { target: { value: "0.8" } })
    fireEvent.click(screen.getByText("添加"))
    await waitFor(() => expect(mocks.addPreferenceForProject).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByText("添加").closest("button")).not.toBeDisabled())

    mocks.deletePreferenceForProject.mockRejectedValueOnce(new Error("delete failed"))
    fireEvent.click(screen.getByLabelText("删除"))
    await waitFor(() => expect(mocks.deletePreferenceForProject).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByLabelText("删除")).not.toBeDisabled())

    mocks.listPreferences.mockRejectedValueOnce(new Error("list failed"))
    mocks.wikiState.project = { id: "p3", path: "/p3" }
    rerender(<WritingPreferenceSection />)
    await waitFor(() => expect(mocks.listPreferences).toHaveBeenCalledWith("/p3"))
  })

  it("pref 无 label → 显示内部 key（label ?? key 兜底）", async () => {
    mocks.listPreferences.mockResolvedValue([
      { id: "p2", key: "deai_boost:句式", value: "1.5", category: "vocabulary", createdAt: "", updatedAt: "" },
    ])
    render(<WritingPreferenceSection />)
    await waitFor(() => expect(screen.getByText("deai_boost:句式")).toBeInTheDocument())
  })

  it("不包含过期版本号文案（v2.5.0 / v2.6）", async () => {
    const { container } = render(<WritingPreferenceSection />)
    await waitFor(() => expect(mocks.listPreferences).toHaveBeenCalledWith("/p1"))
    expect(container.textContent).not.toContain("v2.5.0")
    expect(container.textContent).not.toContain("v2.6")
  })
})
