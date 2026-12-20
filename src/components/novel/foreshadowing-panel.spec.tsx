// @vitest-environment jsdom
/**
 * ForeshadowingPanel — 伏笔面板。
 * 覆盖：无项目、加载骨架、store 数据（未解决/已解决分区、状态徽标、描述可选、
 * resolvedChapter 兜底）、空 store、加载失败、dataVersion 重取、陈旧请求忽略。
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { Foreshadowing, ForeshadowingStore } from "@/lib/novel/memory"

const tMock = vi.hoisted(() => ({
  t: vi.fn((key: string, opts?: Record<string, unknown>) => (opts ? `${key}::${JSON.stringify(opts)}` : key)),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: tMock.t }),
}))

const wiki = vi.hoisted(() => ({
  state: {
    project: { id: "p1", name: "Novel", path: "E:/Novel" } as { id: string; name: string; path: string } | null,
    dataVersion: 0,
    bumpDataVersion: vi.fn(),
  },
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: typeof wiki.state) => unknown) => selector(wiki.state),
  }
})

const tracker = vi.hoisted(() => ({
  loadForeshadowingTracker: vi.fn<(path: string) => Promise<ForeshadowingStore>>(async () => ({ items: [], lastUpdated: "" })),
  saveForeshadowingTracker: vi.fn<(path: string, store: ForeshadowingStore) => Promise<void>>(async () => {}),
}))

vi.mock("@/lib/novel/planning/foreshadowing-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning/foreshadowing-tracker")>()
  return {
    ...actual,
    loadForeshadowingTracker: tracker.loadForeshadowingTracker,
    saveForeshadowingTracker: tracker.saveForeshadowingTracker,
  }
})

const helperMocks = vi.hoisted(() => ({
  addForeshadowingToItemsOverride: null as
    | ((...args: unknown[]) => unknown)
    | null,
}))

vi.mock("./foreshadowing-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./foreshadowing-helpers")>()
  return {
    ...actual,
    addForeshadowingToItems: (...args: Parameters<typeof actual.addForeshadowingToItems>) =>
      helperMocks.addForeshadowingToItemsOverride
        ? (helperMocks.addForeshadowingToItemsOverride(...args) as ReturnType<
            typeof actual.addForeshadowingToItems
          >)
        : actual.addForeshadowingToItems(...args),
  }
})

import { ForeshadowingPanel, type ForeshadowingPanelProps } from "./foreshadowing-panel"

function makeStore(overrides: Partial<ForeshadowingStore> = {}): ForeshadowingStore {
  return {
    items: [
      { id: "f1", name: "玉牌", description: "刻着神秘符文的玉牌", status: "planted", plantedChapter: 2, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      { id: "f2", name: "旧友", description: "", status: "advanced", plantedChapter: 5, advancedChapters: [6], relatedCharacters: [], relatedEvents: [], notes: "" },
      { id: "f3", name: "密信", description: "一封没有署名的信", status: "resolved", plantedChapter: 1, advancedChapters: [], resolvedChapter: 12, relatedCharacters: [], relatedEvents: [], notes: "" },
    ],
    lastUpdated: "2026-07-25T10:00:00.000Z",
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  wiki.state.project = { id: "p1", name: "Novel", path: "E:/Novel" }
  wiki.state.dataVersion = 0
  wiki.state.bumpDataVersion = vi.fn()
  tracker.loadForeshadowingTracker.mockResolvedValue(makeStore())
  tracker.saveForeshadowingTracker.mockResolvedValue(undefined)
})

afterEach(() => cleanup())

describe("ForeshadowingPanel", () => {
  it("renders nothing when no project is open", () => {
    wiki.state.project = null
    render(<ForeshadowingPanel />)
    expect(tracker.loadForeshadowingTracker).not.toHaveBeenCalled()
  })

  it("shows the loading skeleton while fetching", async () => {
    let resolve!: (v: ForeshadowingStore) => void
    tracker.loadForeshadowingTracker.mockImplementationOnce(() => new Promise((res) => { resolve = res }))
    render(<ForeshadowingPanel />)
    expect(screen.getByRole("status")).toBeInTheDocument()
    resolve(makeStore())
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument())
  })

  it("renders the title with a warning bulb when unresolved items exist", async () => {
    const { container } = render(<ForeshadowingPanel />)
    expect(await screen.findByText("novel.foreshadowing.title")).toBeInTheDocument()
    // 有未解决项 → 标题灯泡点亮（源码 unresolved.length > 0 分支，foreshadowing-panel.tsx:60）
    expect(container.querySelector(".lucide-lightbulb")?.classList.contains("text-warning")).toBe(true)
    expect(screen.getByText(/novel.foreshadowing.summary/)).toBeInTheDocument()
    // 未解决分区
    expect(screen.getByText(/novel.foreshadowing.unresolved.*\(2\)/)).toBeInTheDocument()
    expect(screen.getByText("玉牌")).toBeInTheDocument()
    expect(screen.getByText("旧友")).toBeInTheDocument()
    expect(screen.getByText("刻着神秘符文的玉牌")).toBeInTheDocument()
    // 状态徽标按 status 映射 label key
    expect(screen.getByText("novel.foreshadowing.planted")).toBeInTheDocument()
    expect(screen.getByText("novel.foreshadowing.advanced")).toBeInTheDocument()
    // f1/f2 两个未解决项各渲染一行 plantedAt
    expect(screen.getAllByText(/novel.foreshadowing.plantedAt/)).toHaveLength(2)
    // 已解决分区
    expect(screen.getByText(/novel.foreshadowing.resolved.*\(1\)/)).toBeInTheDocument()
    expect(screen.getByText("密信")).toBeInTheDocument()
    expect(screen.getByText(/novel.foreshadowing.resolvedAt/)).toBeInTheDocument()
    expect(tracker.loadForeshadowingTracker).toHaveBeenCalledWith("E:/Novel")
  })

  it("renders only the resolved section when no unresolved items exist", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: [makeStore().items[2]] }),
    )
    render(<ForeshadowingPanel />)
    await screen.findByText("novel.foreshadowing.title")
    expect(screen.queryByText(/novel.foreshadowing.unresolved.*\(/)).not.toBeInTheDocument()
    expect(screen.getByText(/novel.foreshadowing.resolved.*\(1\)/)).toBeInTheDocument()
  })

  it("renders only the unresolved section when no resolved items exist", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: [makeStore().items[0], makeStore().items[1]] }),
    )
    render(<ForeshadowingPanel />)
    await screen.findByText("novel.foreshadowing.title")
    expect(screen.queryByText(/novel.foreshadowing.resolved.*\(/)).not.toBeInTheDocument()
    expect(screen.getByText(/novel.foreshadowing.unresolved.*\(2\)/)).toBeInTheDocument()
  })

  it("falls back to a default chapter placeholder when resolvedChapter is missing", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: [{ ...makeStore().items[2], resolvedChapter: undefined }] }),
    )
    render(<ForeshadowingPanel />)
    await screen.findByText("novel.foreshadowing.title")
    expect(screen.getByText(/novel.foreshadowing.resolvedAt.*"?"/)).toBeInTheDocument()
  })

  it("shows the no-data state for an empty store", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue(makeStore({ items: [] }))
    render(<ForeshadowingPanel />)
    expect(await screen.findByText("novel.foreshadowing.noData")).toBeInTheDocument()
    expect(screen.getByText("novel.foreshadowing.noDataHint")).toBeInTheDocument()
  })

  it("shows the no-data state when loading fails", async () => {
    tracker.loadForeshadowingTracker.mockRejectedValue(new Error("boom"))
    render(<ForeshadowingPanel />)
    expect(await screen.findByText("novel.foreshadowing.noData")).toBeInTheDocument()
  })

  it("falls back to default styles/labels for unknown statuses in the unresolved section", async () => {
    // 磁盘 store 数据无运行时类型约束：旧版本/损坏数据可能带地图之外的 status
    // → STATUS_BULB_CLASS/STATUS_BADGE/STATUS_LABEL_KEY 的 ?? 兜底分支
    const unknown = makeStore().items[0]
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: [{ ...unknown, status: "planned" as unknown as "planted", id: "f-u" }] }),
    )
    const { container } = render(<ForeshadowingPanel />)
    await screen.findByText("novel.foreshadowing.title")
    // 条目灯泡（源码 L93）无映射 class → ?? "" 兜底（标题灯泡因 unresolved>0 恒亮，不能用作断言）
    const bulbs = Array.from(container.querySelectorAll(".lucide-lightbulb"))
    const itemBulb = bulbs.find((b) => !b.classList.contains("text-warning")) ?? bulbs[1]
    expect(itemBulb.classList.contains("text-warning/40")).toBe(false)
    // 徽标无映射 class → ?? "" 兜底；label → ?? unresolved 兜底
    const badges = screen.getByText("novel.foreshadowing.unresolved")
    expect(badges.className).not.toContain("bg-warning/15")
  })

  it("refetches when dataVersion changes", async () => {
    const { rerender } = render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")
    expect(tracker.loadForeshadowingTracker).toHaveBeenCalledTimes(1)
    wiki.state.dataVersion = 1
    rerender(<ForeshadowingPanel />)
    await waitFor(() => expect(tracker.loadForeshadowingTracker).toHaveBeenCalledTimes(2))
  })

  it("ignores a stale failure after unmount (cancelled catch guard)", async () => {
    let rejectTracker!: (e: Error) => void
    tracker.loadForeshadowingTracker.mockImplementationOnce(
      () => new Promise((_res, rej) => { rejectTracker = rej }),
    )
    const { unmount } = render(<ForeshadowingPanel />)
    unmount()
    await act(async () => { rejectTracker(new Error("迟到失败")) })
    // cancelled=true → .catch 的 `if (!cancelled)` 静默跳过，不崩溃
  })

  it("ignores a stale fetch after project change (cancelled flag)", async () => {
    let resolveFirst!: (v: ForeshadowingStore) => void
    tracker.loadForeshadowingTracker.mockImplementationOnce(() => new Promise((res) => { resolveFirst = res }))
    const { rerender } = render(<ForeshadowingPanel />)
    wiki.state.project = { id: "p2", name: "Other", path: "E:/Other" }
    rerender(<ForeshadowingPanel />)
    resolveFirst(makeStore({ items: [{ ...makeStore().items[0], name: "陈旧伏笔" }] }))
    await waitFor(() => expect(tracker.loadForeshadowingTracker).toHaveBeenCalledTimes(2))
    expect(screen.queryByText("陈旧伏笔")).not.toBeInTheDocument()
  })

  it("甘特 helpers：缺 advancedChapters/NaN 章节的防御回退", async () => {
    const { getForeshadowingGanttWindow, getForeshadowingGanttBar } = await import("./foreshadowing-panel")
    const sparse = {
      id: "fx", name: "残缺", description: "", status: "planted",
      plantedChapter: 2, relatedCharacters: [], relatedEvents: [], notes: "",
    } as unknown as import("@/lib/novel/memory").Foreshadowing
    // advancedChapters 缺省 → ?? [] 右侧，窗口正常收敛
    expect(getForeshadowingGanttWindow([sparse], 5)).toEqual({ min: 2, max: 5 })
    // 损坏章节号 NaN → {1,1} 回退（Number.isFinite 守卫）
    const nanItem = { ...sparse, plantedChapter: NaN }
    expect(getForeshadowingGanttWindow([nanItem], 5)).toEqual({ min: 1, max: 1 })
    // advanced 但推进记录字段缺失 → ?? [] 右侧 → last=undefined → normal（不标超期）
    const { advancedChapters: _omit, ...advNoField } = { ...sparse, id: "fa", status: "advanced" as const, advancedChapters: [] as number[] }
    expect(getForeshadowingGanttBar(advNoField as unknown as import("@/lib/novel/memory").Foreshadowing, 20)).toEqual({ start: 2, end: 20, level: "normal" })
    expect(_omit).toEqual([])
    // advanced 上次推进超 10 章 → warning
    const advStale = { ...sparse, id: "fw", status: "advanced" as const, advancedChapters: [3] }
    expect(getForeshadowingGanttBar(advStale, 20)).toEqual({ start: 2, end: 20, level: "warning" })
  })

  it("甘特 helpers：窗口/超期判定与默认 store 数据一致", async () => {
    const { getForeshadowingGanttWindow, getForeshadowingGanttBar } = await import("./foreshadowing-panel")
    const items = makeStore().items
    // planted 最小 1 章；最大 max(12 回收, advanced 6)=12
    expect(getForeshadowingGanttWindow(items, 12)).toEqual({ min: 1, max: 12 })
    // f1 planted@2，当前 12 章 → 10 章未推进 → critical，且 end 延至当前章
    expect(getForeshadowingGanttBar(items[0], 12)).toEqual({ start: 2, end: 12, level: "critical" })
    // f2 advanced，上次推进 6 章 → 未达 advancedStale(10) → normal
    expect(getForeshadowingGanttBar(items[1], 12).level).toBe("normal")
    // f3 resolved 1→12，end 收敛回收章
    expect(getForeshadowingGanttBar(items[2], 12)).toEqual({ start: 1, end: 12, level: "normal" })
  })

  it("甘特渲染：容器+三行条目，超期行标 critical", async () => {
    render(<ForeshadowingPanel />)
    const gantt = await screen.findByTestId("foreshadowing-gantt")
    expect(gantt).toBeInTheDocument()
    expect(screen.getByTestId("foreshadowing-gantt-row-f1").getAttribute("data-overdue")).toBe("critical")
    expect(screen.getByTestId("foreshadowing-gantt-row-f2").getAttribute("data-overdue")).toBe("normal")
    // f2 推进刻度：第 6 章圆点
    expect(screen.getByText("2→12")).toBeInTheDocument()
    expect(screen.getByText("1→12")).toBeInTheDocument()
  })

  it("稀疏条目（缺 advancedChapters）仍渲染且甘特行正常", async () => {
    const sparse = {
      id: "fx", name: "残缺伏笔", description: "", status: "planted",
      plantedChapter: 2, relatedCharacters: [], relatedEvents: [], notes: "",
    }
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: [sparse as unknown as import("@/lib/novel/memory").Foreshadowing] }),
    )
    render(<ForeshadowingPanel />)
    expect(await screen.findByText("残缺伏笔")).toBeInTheDocument()
    // 缺 advancedChapters：touchesRange ?? 右侧 + 甘特刻度 ?? 右侧
    expect(screen.getByTestId("foreshadowing-gantt-row-fx")).toBeInTheDocument()
  })

  it("同章双伏笔共用一组 plantedAt（groupByChapter bucket 命中）", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue(makeStore({
      items: [
        { id: "fa", name: "甲伏笔", description: "", status: "planted", plantedChapter: 2, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
        { id: "fb", name: "乙伏笔", description: "", status: "planted", plantedChapter: 2, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
    }))
    render(<ForeshadowingPanel />)
    expect(await screen.findByText("甲伏笔")).toBeInTheDocument()
    expect(screen.getByText("乙伏笔")).toBeInTheDocument()
    // 同章只渲染一个 plantedAt 分组头
    expect(screen.getAllByText(/novel.foreshadowing.plantedAt/)).toHaveLength(1)
  })

  it("缺字段条目在范围外时仍求值 touchesRange（?? 右侧），仅被滤掉", async () => {
    const sparse = {
      id: "fx", name: "残缺伏笔", description: "", status: "planted",
      plantedChapter: 2, relatedCharacters: [], relatedEvents: [], notes: "",
    }
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: [sparse as unknown as import("@/lib/novel/memory").Foreshadowing] }),
    )
    render(<ForeshadowingPanel />)
    await screen.findByText("残缺伏笔")
    // 收窄范围排除第 2 章：planted/resolved 均失配 → advanced ?? [] 求值后滤掉
    fireEvent.change(screen.getByPlaceholderText("1"), { target: { value: "100" } })
    await waitFor(() => expect(screen.queryByText("残缺伏笔")).not.toBeInTheDocument())
  })

  it("超期 warning 行渲染 warning 色并标 data-overdue", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue(makeStore({
      items: [
        { id: "fw", name: "陈旧推进", description: "", status: "advanced", plantedChapter: 1, advancedChapters: [1], relatedCharacters: [], relatedEvents: [], notes: "" },
        { id: "fn", name: "新线", description: "", status: "planted", plantedChapter: 15, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
    }))
    render(<ForeshadowingPanel />)
    const row = await screen.findByTestId("foreshadowing-gantt-row-fw")
    expect(row.getAttribute("data-overdue")).toBe("warning")
    expect(row.innerHTML).toContain("bg-warning/80")
  })

  it("超 60 条截断并提示剩余条数", async () => {
    const items = Array.from({ length: 61 }, (_, i) => ({
      id: `f${i}`, name: `伏笔${i}`, description: "", status: "planted",
      plantedChapter: i + 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "",
    }))
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: items as unknown as import("@/lib/novel/memory").Foreshadowing[] }),
    )
    render(<ForeshadowingPanel />)
    expect(await screen.findByText(/还有1条/)).toBeInTheDocument()
  })

  it("未解决缺 plantedChapter 的分组走 ? 桶（按钮守卫 else 面）", async () => {
    // 损坏数据：埋设章节缺失但有推进记录 → touchesRange 经 advanced 命中可见，
    // 分组键回退 "?"（与未知 status 回退同属 store 无类型约束的防御面）。
    const noChapter = {
      id: "fq", name: "无章伏笔", description: "", status: "planted",
      advancedChapters: [3], relatedCharacters: [], relatedEvents: [], notes: "",
    }
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: [noChapter as unknown as import("@/lib/novel/memory").Foreshadowing] }),
    )
    render(<ForeshadowingPanel />)
    // 章节按钮标题回退 "?"，条目照常渲染不崩溃
    expect(await screen.findByText(/novel.foreshadowing.plantedAt.*"\?"/)).toBeInTheDocument()
    expect(screen.getAllByText(/无章伏笔/).length).toBeGreaterThan(0)
    // 点击 "?" 分组按钮：守卫 else 面（不断言跳转，只断言不崩溃不跳转）
    const utils = await import("@/lib/novel/chapter")
    const spy = vi.spyOn(utils, "findChapterFileByNumber")
    try {
      fireEvent.click(screen.getByText(/novel.foreshadowing.plantedAt.*"\?"/))
      await waitFor(() => expect(screen.getAllByText(/无章伏笔/).length).toBeGreaterThan(0))
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it("已解决缺 resolvedChapter 的分组排序兜底（两序各渲染一次）", async () => {
    const noResolved = { ...makeStore().items[2], id: "fr1", resolvedChapter: undefined }
    const ch5 = { ...makeStore().items[2], id: "fr2", name: "五章回收", resolvedChapter: 5 }
    tracker.loadForeshadowingTracker.mockResolvedValue(makeStore({ items: [noResolved, ch5] }))
    const { unmount } = render(<ForeshadowingPanel />)
    await screen.findByText("novel.foreshadowing.title")
    expect(screen.getByText("五章回收")).toBeInTheDocument()
    unmount()
    cleanup()
    tracker.loadForeshadowingTracker.mockResolvedValue(makeStore({ items: [ch5, noResolved] }))
    render(<ForeshadowingPanel />)
    await screen.findByText("novel.foreshadowing.title")
    expect(screen.getByText("五章回收")).toBeInTheDocument()
    expect(screen.getByText(/novel.foreshadowing.resolvedAt.*"\?"/)).toBeInTheDocument()
    // 点击 "?" 回收分组按钮：守卫 else 面（不跳转不崩溃）
    const utils = await import("@/lib/novel/chapter")
    const spy = vi.spyOn(utils, "findChapterFileByNumber")
    try {
      fireEvent.click(screen.getByText(/novel.foreshadowing.resolvedAt.*"\?"/))
      await waitFor(() => expect(screen.getByText("五章回收")).toBeInTheDocument())
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it("Q14-C 关联角色徒标：有 relatedCharacters 时渲染，空数组不渲染", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue(makeStore({
      items: [
        { id: "f1", name: "玉牌", description: "", status: "planted", plantedChapter: 2, advancedChapters: [], relatedCharacters: ["林逸", "苏晓"], relatedEvents: [], notes: "" },
        { id: "f2", name: "旧友", description: "", status: "advanced", plantedChapter: 5, advancedChapters: [6], relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
    }))
    render(<ForeshadowingPanel />)
    const badge = await screen.findByTestId("foreshadow-related-f1")
    expect(badge.textContent).toContain("林逸")
    expect(badge.textContent).toContain("苏晓")
    expect(screen.queryByTestId("foreshadow-related-f2")).not.toBeInTheDocument()
  })
})


describe("W1 补强：范围筛选与章节跳转", () => {
  it("范围起输入过滤伏笔列表（planted/advanced/resolved 任一命中即保留）", async () => {
    render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")
    // 默认 store：玉牌 planted 2；旧友 planted 5/advanced 6；密信 planted 1/resolved 12
    fireEvent.change(screen.getByPlaceholderText("1"), { target: { value: "6" } })
    // 玉牌（仅 planted 2）被滤掉；旧友（advanced 6 命中）与密信（resolved 12 命中）保留
    await waitFor(() => expect(screen.queryByText("玉牌")).not.toBeInTheDocument())
    expect(screen.getByText("旧友")).toBeInTheDocument()
    expect(screen.getByText("密信")).toBeInTheDocument()
  })

  it("范围止输入过滤（to 上限）", async () => {
    render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")
    fireEvent.change(screen.getByPlaceholderText("∞"), { target: { value: "2" } })
    // 旧友（最小相关章 5）被滤掉；玉牌 planted 2 与密信 planted 1 保留
    await waitFor(() => expect(screen.queryByText("旧友")).not.toBeInTheDocument())
    expect(screen.getByText("玉牌")).toBeInTheDocument()
    expect(screen.getByText("密信")).toBeInTheDocument()
  })

  it("点击 planted/resolved 章按钮 → 打开对应章节文件（setSelectedFile）", async () => {
    const utils = await import("@/lib/novel/chapter")
    const spy = vi.spyOn(utils, "findChapterFileByNumber").mockResolvedValue("E:/Novel/ch02.md")
    const setSelectedFile = vi.fn()
    ;(wiki.state as unknown as Record<string, unknown>).setSelectedFile = setSelectedFile
    try {
      render(<ForeshadowingPanel />)
      await screen.findByText("玉牌")
      fireEvent.click(screen.getAllByText(/novel.foreshadowing.plantedAt/)[0])
      await waitFor(() => expect(setSelectedFile).toHaveBeenCalledWith("E:/Novel/ch02.md"))
      expect(spy).toHaveBeenCalledWith("E:/Novel", 2)
      fireEvent.click(screen.getByText(/novel.foreshadowing.resolvedAt/))
      await waitFor(() => expect(spy).toHaveBeenCalledWith("E:/Novel", 12))
    } finally {
      spy.mockRestore()
      delete (wiki.state as unknown as Record<string, unknown>).setSelectedFile
    }
  })

  it("章节文件不存在时点击不崩溃（path null → 静默跳过）", async () => {
    // 真实 findChapterFileByNumber 在 E:/Novel 上返回 null（目录不存在）
    render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")
    fireEvent.click(screen.getAllByText(/novel.foreshadowing.plantedAt/)[0])
    await waitFor(() => expect(screen.getByText("玉牌")).toBeInTheDocument())
  })
})

describe("TASK-W3-12: 原位 CRUD、abandoned 状态流转与 500 条目容量上限", () => {
  function makeBulkItems(count: number): Foreshadowing[] {
    return Array.from({ length: count }, (_, i) => ({
      id: `bulk_${i + 1}`,
      name: `伏笔条目-${i + 1}`,
      description: "",
      status: "planted",
      plantedChapter: (i % 20) + 1,
      advancedChapters: [],
      relatedCharacters: [],
      relatedEvents: [],
      notes: "",
    }))
  }

  it("达到 500 条目上限时明确阻断新增并展示可见提示，499 条可新增第 500 条后阻断第 501 条", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: makeBulkItems(500) }),
    )
    const { unmount } = render(<ForeshadowingPanel />)
    await screen.findByText("novel.foreshadowing.title")

    expect(screen.getByTestId("foreshadowing-capacity-limit")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("foreshadowing-add-btn"))
    expect(screen.queryByTestId("foreshadowing-editor-form")).not.toBeInTheDocument()
    expect(screen.getByTestId("foreshadowing-capacity-error")).toBeInTheDocument()
    expect(tracker.saveForeshadowingTracker).not.toHaveBeenCalled()
    unmount()
    cleanup()

    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: makeBulkItems(499) }),
    )
    render(<ForeshadowingPanel />)
    await screen.findByText("novel.foreshadowing.title")
    expect(screen.queryByTestId("foreshadowing-capacity-limit")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("foreshadowing-add-btn"))
    expect(screen.getByTestId("foreshadowing-editor-form")).toBeInTheDocument()
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: "第500条伏笔" } })
    fireEvent.change(screen.getByTestId("foreshadowing-form-planted-chapter"), { target: { value: "12" } })
    fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))

    await waitFor(() => expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(1))
    const savedStore = tracker.saveForeshadowingTracker.mock.calls[0][1]
    expect(savedStore.items).toHaveLength(500)
    expect(wiki.state.bumpDataVersion).toHaveBeenCalledTimes(1)

    await waitFor(() => expect(screen.getByTestId("foreshadowing-capacity-limit")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("foreshadowing-add-btn"))
    expect(screen.queryByTestId("foreshadowing-editor-form")).not.toBeInTheDocument()
    expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(1)
  }, 30_000)

  it("abandoned 状态切换通过 markAbandoned 守卫并持久保存，在 all 与 abandoned 筛选桶均可正确展示", async () => {
    let persisted = makeStore()
    tracker.loadForeshadowingTracker.mockImplementation(async () => ({
      items: persisted.items.map((item) => ({
        ...item,
        advancedChapters: [...item.advancedChapters],
        relatedCharacters: [...item.relatedCharacters],
        relatedEvents: [...item.relatedEvents],
      })),
      lastUpdated: persisted.lastUpdated,
    }))
    tracker.saveForeshadowingTracker.mockImplementation(async (_pp, nextStore) => {
      persisted = nextStore
    })

    const { unmount } = render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")

    // resolved 条目不允许出现废弃动作按钮
    expect(screen.queryByTestId("foreshadowing-abandon-f3")).not.toBeInTheDocument()
    expect(screen.getByTestId("foreshadowing-abandon-f1")).toBeInTheDocument()

    // 将 f1（planted）标记废弃
    fireEvent.click(screen.getByTestId("foreshadowing-abandon-f1"))
    await waitFor(() => expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(1))
    expect(persisted.items.find((i) => i.id === "f1")?.status).toBe("abandoned")
    expect(wiki.state.bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("foreshadowing-abandoned-section")).toBeInTheDocument()
    expect(screen.getByText("novel.foreshadowing.abandoned")).toBeInTheDocument()
    unmount()
    cleanup()

    // 重新挂载从磁盘重载：abandoned 状态持久化，在 all 与 abandoned 筛选下均可见
    render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")
    expect(screen.getByTestId("foreshadowing-abandoned-section")).toBeInTheDocument()
    expect(screen.getByTestId("foreshadowing-card-f1")).toBeInTheDocument()
    expect(screen.queryByTestId("foreshadowing-abandon-f1")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("foreshadowing-filter-abandoned"))
    expect(screen.getByTestId("foreshadowing-card-f1")).toBeInTheDocument()
    expect(screen.queryByTestId("foreshadowing-card-f2")).not.toBeInTheDocument()
    expect(screen.queryByTestId("foreshadowing-card-f3")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("foreshadowing-filter-unresolved"))
    expect(screen.queryByTestId("foreshadowing-card-f1")).not.toBeInTheDocument()
    expect(screen.getByTestId("foreshadowing-card-f2")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("foreshadowing-filter-all"))
    expect(screen.getByTestId("foreshadowing-card-f1")).toBeInTheDocument()
    expect(screen.getByTestId("foreshadowing-card-f2")).toBeInTheDocument()
    expect(screen.getByTestId("foreshadowing-card-f3")).toBeInTheDocument()
  })

  it("原位 CRUD（空态新建、编辑、快速回收、删除）及表单必填/重名/章号校验", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue(makeStore({ items: [] }))
    render(<ForeshadowingPanel />)
    await screen.findByText("novel.foreshadowing.noData")

    // 空态下直接新建首条伏笔
    fireEvent.click(screen.getByTestId("foreshadowing-add-btn"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: "   " } })
    fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))
    expect(screen.getByTestId("foreshadowing-form-error").textContent).toContain("novel.foreshadowing.validation.nameRequired")
    expect(tracker.saveForeshadowingTracker).not.toHaveBeenCalled()

    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: "青铜钥匙" } })
    fireEvent.change(screen.getByTestId("foreshadowing-form-planted-chapter"), { target: { value: "0" } })
    fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))
    expect(screen.getByTestId("foreshadowing-form-error").textContent).toContain("novel.foreshadowing.validation.plantedChapterInvalid")

    fireEvent.change(screen.getByTestId("foreshadowing-form-planted-chapter"), { target: { value: "3" } })
    fireEvent.change(screen.getByTestId("foreshadowing-form-advanced-chapters"), { target: { value: "5, 8" } })
    fireEvent.change(screen.getByTestId("foreshadowing-form-related-characters"), { target: { value: "林逸, 苏晓" } })
    fireEvent.change(screen.getByTestId("foreshadowing-form-description"), { target: { value: "密室门锁之钥" } })
    fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))

    await waitFor(() => expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(1))
    const afterCreate = tracker.saveForeshadowingTracker.mock.calls[0][1]
    expect(afterCreate.items).toHaveLength(1)
    const createdId = afterCreate.items[0].id
    expect(createdId).toMatch(/^[a-zA-Z0-9_-]+$/)
    expect(afterCreate.items[0]).toMatchObject({
      name: "青铜钥匙",
      status: "planted",
      plantedChapter: 3,
      advancedChapters: [5, 8],
      relatedCharacters: ["林逸", "苏晓"],
      description: "密室门锁之钥",
    })
    expect(wiki.state.bumpDataVersion).toHaveBeenCalledTimes(1)

    // 编辑该条伏笔
    await screen.findByTestId(`foreshadowing-edit-${createdId}`)
    fireEvent.click(screen.getByTestId(`foreshadowing-edit-${createdId}`))
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: "玄铁钥匙" } })
    fireEvent.change(screen.getByTestId("foreshadowing-form-notes"), { target: { value: "第二卷回收" } })
    fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))

    await waitFor(() => expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(2))
    expect(tracker.saveForeshadowingTracker.mock.calls[1][1].items[0]).toMatchObject({
      id: createdId,
      name: "玄铁钥匙",
      notes: "第二卷回收",
    })

    // 快速回收
    fireEvent.click(screen.getByTestId(`foreshadowing-resolve-${createdId}`))
    await waitFor(() => expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(3))
    expect(tracker.saveForeshadowingTracker.mock.calls[2][1].items[0].status).toBe("resolved")

    // 删除
    fireEvent.click(screen.getByTestId(`foreshadowing-delete-${createdId}`))
    await waitFor(() => expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(4))
    expect(tracker.saveForeshadowingTracker.mock.calls[3][1].items).toEqual([])
    expect(wiki.state.bumpDataVersion).toHaveBeenCalledTimes(4)
  })

  it("保存失败时保留表单草稿与原状态以便重试，绝不提前翻转 UI 或调用 bumpDataVersion", async () => {
    render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")

    fireEvent.click(screen.getByTestId("foreshadowing-edit-f1"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: "受损玉牌" } })

    tracker.saveForeshadowingTracker.mockRejectedValueOnce(new Error("disk-full"))
    fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))

    await waitFor(() => expect(screen.getByTestId("foreshadowing-save-error").textContent).toContain("disk-full"))
    expect(wiki.state.bumpDataVersion).not.toHaveBeenCalled()
    // 表单保持打开且草稿完整保留
    expect(screen.getByTestId("foreshadowing-editor-form")).toBeInTheDocument()
    expect((screen.getByTestId("foreshadowing-form-name") as HTMLInputElement).value).toBe("受损玉牌")

    // 恢复后直接重试成功
    tracker.saveForeshadowingTracker.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))
    await waitFor(() => expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(2))
    expect(wiki.state.bumpDataVersion).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByTestId("foreshadowing-editor-form")).not.toBeInTheDocument())
  })

  it("异步安全守卫：连点并发锁定 + 保存期间切换项目/卸载不泄漏旧写回", async () => {
    let resolveFirstSave: (() => void) | null = null
    tracker.saveForeshadowingTracker.mockImplementationOnce(
      () => new Promise<void>((res) => { resolveFirstSave = res }),
    )

    const { rerender, unmount } = render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")

    // 连点两次废弃按钮：in-flight 锁只放行一次写盘
    fireEvent.click(screen.getByTestId("foreshadowing-abandon-f1"))
    fireEvent.click(screen.getByTestId("foreshadowing-abandon-f1"))
    expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(1)

    // 未完成前切换项目：旧保存落地后不得触发 bumpDataVersion
    wiki.state.project = { id: "p2", name: "Other", path: "E:/Other" }
    rerender(<ForeshadowingPanel />)
    await act(async () => {
      resolveFirstSave?.()
      await Promise.resolve()
    })
    expect(wiki.state.bumpDataVersion).not.toHaveBeenCalled()

    // 新项目发起保存并在等待期间卸载：同样不得触发 bumpDataVersion
    await screen.findByTestId("foreshadowing-abandon-f2")
    let resolveSecondSave: (() => void) | null = null
    tracker.saveForeshadowingTracker.mockImplementationOnce(
      () => new Promise<void>((res) => { resolveSecondSave = res }),
    )
    fireEvent.click(screen.getByTestId("foreshadowing-abandon-f2"))
    expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(2)
    unmount()
    await act(async () => {
      resolveSecondSave?.()
      await Promise.resolve()
    })
    expect(wiki.state.bumpDataVersion).not.toHaveBeenCalled()
  })

  it("Check #15 单写手与边界门禁：UI 源码严禁直调 writeFile 或深导入 @/lib/novel/*", () => {
    const ALLOWED_NOVEL_BARREL_RE = /^@\/lib\/novel(?:\/(?:canon|chapter|character|context|control-plane|de-ai|director|export-kit|governance|memory|pipeline|review|skills|tools))?$/
    for (const file of ["foreshadowing-panel.tsx", "foreshadowing-helpers.ts", "foreshadowing-widgets.tsx"]) {
      const source = readFileSync(resolve(__dirname, file), "utf8")
      expect(source).not.toMatch(/\b(writeFile|writeFileAtomic|writeFilesAtomic)\b/)
      for (const match of source.matchAll(/from\s+["'](@\/lib\/novel[^"']*)["']/g)) {
        expect(match[1]).toMatch(ALLOWED_NOVEL_BARREL_RE)
      }
    }
  })

  it("可访问性基线：所有渲染按钮均具备显式 type 与可访问名称", async () => {
    const { container } = render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")
    fireEvent.click(screen.getByTestId("foreshadowing-add-btn"))
    const buttons = Array.from(container.querySelectorAll("button"))
    expect(buttons.length).toBeGreaterThan(0)
    for (const btn of buttons) {
      const typeAttr = btn.getAttribute("type")
      expect(typeAttr === "button" || typeAttr === "submit").toBe(true)
      const hasLabel = Boolean(btn.getAttribute("aria-label")?.trim() || btn.textContent?.trim())
      expect(hasLabel).toBe(true)
    }
  })

  it("读取失败提供重试按钮且不开放写入入口；重试成功后恢复正常编辑", async () => {
    tracker.loadForeshadowingTracker
      .mockRejectedValueOnce(new Error("io-timeout"))
      .mockResolvedValueOnce(makeStore())
    render(<ForeshadowingPanel />)

    await screen.findByTestId("foreshadowing-load-error")
    expect(screen.getByTestId("foreshadowing-add-btn")).toBeDisabled()
    fireEvent.click(screen.getByTestId("foreshadowing-retry-btn"))
    await screen.findByText("玉牌")
    expect(screen.getByTestId("foreshadowing-add-btn")).not.toBeDisabled()
  })

  it("筛选桶位命中空列表时显示 filteredEmpty 提示，切换回 all 后恢复展示", async () => {
    render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")
    fireEvent.click(screen.getByTestId("foreshadowing-filter-abandoned"))
    expect(screen.getByTestId("foreshadowing-filtered-empty")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("foreshadowing-filter-all"))
    expect(screen.getByText("玉牌")).toBeInTheDocument()
  })

  it("STD-W3-06：新建提交遇到非容量校验失败时展示 saveError 提示且保留草稿", async () => {
    render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")

    fireEvent.click(screen.getByTestId("foreshadowing-add-btn"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), {
      target: { value: "新伏笔线索" },
    })

    helperMocks.addForeshadowingToItemsOverride = () => ({
      ok: false,
      code: "cannotCreateAbandoned",
    })
    try {
      fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))
      const alert = await screen.findByTestId("foreshadowing-save-error")
      expect(alert.textContent).toContain("novel.foreshadowing.validation.cannotCreateAbandoned")
      expect(tracker.saveForeshadowingTracker).not.toHaveBeenCalled()
      expect(screen.getByTestId("foreshadowing-editor-form")).toBeInTheDocument()
      expect(
        (screen.getByTestId("foreshadowing-form-name") as HTMLInputElement).value,
      ).toBe("新伏笔线索")
    } finally {
      helperMocks.addForeshadowingToItemsOverride = null
    }
  })

  it("STD-W35-09：校验失败后点击取消关闭表单并清除残留 saveError", async () => {
    render(<ForeshadowingPanel />)
    await screen.findByText("玉牌")

    fireEvent.click(screen.getByTestId("foreshadowing-add-btn"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), {
      target: { value: "陈旧错误测试" },
    })

    helperMocks.addForeshadowingToItemsOverride = () => ({
      ok: false,
      code: "cannotCreateAbandoned",
    })
    try {
      fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))
      await screen.findByTestId("foreshadowing-save-error")
      fireEvent.click(screen.getByTestId("foreshadowing-form-cancel"))
      expect(screen.queryByTestId("foreshadowing-editor-form")).not.toBeInTheDocument()
      expect(screen.queryByTestId("foreshadowing-save-error")).not.toBeInTheDocument()
    } finally {
      helperMocks.addForeshadowingToItemsOverride = null
    }
  })

  it("STD-W35B-01：先触发非容量校验报错后在 500 上限点击新增时清除残留 saveError，仅展示容量拦截提示", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: makeBulkItems(499) }),
    )
    const { rerender } = render(<ForeshadowingPanel />)
    await screen.findByText("novel.foreshadowing.title")

    // 1. 在 499 条时触发一次非容量校验报错，使 foreshadowing-save-error 出现
    fireEvent.click(screen.getByTestId("foreshadowing-add-btn"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), {
      target: { value: "前置报错条目" },
    })
    helperMocks.addForeshadowingToItemsOverride = () => ({
      ok: false,
      code: "cannotCreateAbandoned",
    })
    try {
      fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))
      await screen.findByTestId("foreshadowing-save-error")
    } finally {
      helperMocks.addForeshadowingToItemsOverride = null
    }

    // 2. 外部数据更新使伏笔数达到 500 容量上限（此时旧 saveError 仍在视图上）
    tracker.loadForeshadowingTracker.mockResolvedValue(
      makeStore({ items: makeBulkItems(500) }),
    )
    wiki.state.dataVersion = 1
    rerender(<ForeshadowingPanel />)
    await screen.findByTestId("foreshadowing-capacity-limit")
    expect(screen.getByTestId("foreshadowing-save-error")).toBeInTheDocument()

    // 3. 满额状态下点击新增：容量拦截提示展示，且残留 saveError 必须立即清除
    fireEvent.click(screen.getByTestId("foreshadowing-add-btn"))
    expect(screen.getByTestId("foreshadowing-capacity-error")).toBeInTheDocument()
    expect(screen.queryByTestId("foreshadowing-save-error")).not.toBeInTheDocument()
    expect(screen.queryByTestId("foreshadowing-editor-form")).not.toBeInTheDocument()
  }, 30_000)

  it("foreshadowing-helpers 纯函数边界：500 上限断言、状态分桶与 markAbandoned 空 ID/非法跨态守卫", async () => {
    const helpers = await import("./foreshadowing-helpers")
    const items = makeStore().items
    const abandonedItem: Foreshadowing = {
      id: "f4",
      name: "废线",
      description: "",
      status: "abandoned",
      plantedChapter: 4,
      advancedChapters: [],
      relatedCharacters: [],
      relatedEvents: [],
      notes: "",
    }
    const allWithAbandoned = [...items, abandonedItem]

    // 分桶与筛选
    const buckets = helpers.bucketForeshadowings(allWithAbandoned)
    expect(buckets.planted.map((i) => i.id)).toEqual(["f1"])
    expect(buckets.advanced.map((i) => i.id)).toEqual(["f2"])
    expect(buckets.unresolved.map((i) => i.id)).toEqual(["f1", "f2"])
    expect(buckets.resolved.map((i) => i.id)).toEqual(["f3"])
    expect(buckets.abandoned.map((i) => i.id)).toEqual(["f4"])
    expect(helpers.filterForeshadowings(allWithAbandoned, "abandoned").map((i) => i.id)).toEqual(["f4"])
    expect(helpers.filterForeshadowings(allWithAbandoned, "all")).toHaveLength(4)

    // markAbandoned 安全守卫：拒绝空 ID、resolved、已 abandoned 与未知态
    expect(helpers.tryMarkAbandoned({ ...items[0], id: "  " })).toEqual({ ok: false, code: "invalidId" })
    expect(helpers.tryMarkAbandoned(items[2])).toEqual({ ok: false, code: "invalidTransition" })
    expect(helpers.tryMarkAbandoned(abandonedItem)).toEqual({ ok: false, code: "invalidTransition" })
    expect(
      helpers.tryMarkAbandoned({ ...items[0], status: "planned" as unknown as "planted" }),
    ).toEqual({ ok: false, code: "invalidTransition" })
    expect(helpers.abandonForeshadowingInItems(allWithAbandoned, "")).toEqual({ ok: false, code: "invalidId" })
    expect(helpers.abandonForeshadowingInItems(allWithAbandoned, "missing")).toEqual({ ok: false, code: "notFound" })
    const validAbandon = helpers.abandonForeshadowingInItems(allWithAbandoned, "f2")
    expect(validAbandon.ok).toBe(true)
    if (validAbandon.ok) {
      expect(validAbandon.value.updated.status).toBe("abandoned")
      expect(items[1].status).toBe("advanced")
    }

    // 500 容量上限断言 + 新建禁止直落 abandoned + 重名/非法章节校验
    const fiveHundred = makeBulkItems(helpers.FORESHADOWING_MAX_ITEMS)
    expect(helpers.assertForeshadowingCapacity(fiveHundred)).toEqual({ ok: false, code: "capacityExceeded" })
    expect(
      helpers.addForeshadowingToItems(fiveHundred, helpers.createEmptyFormDraft(1)),
    ).toEqual({ ok: false, code: "capacityExceeded" })
    expect(
      helpers.addForeshadowingToItems(items, { ...helpers.createEmptyFormDraft(1), name: "新线", status: "abandoned" }),
    ).toEqual({ ok: false, code: "cannotCreateAbandoned" })
    expect(
      helpers.addForeshadowingToItems(items, { ...helpers.createEmptyFormDraft(1), name: "玉牌" }),
    ).toEqual({ ok: false, code: "nameDuplicate" })
    expect(
      helpers.addForeshadowingToItems(items, {
        ...helpers.createEmptyFormDraft(1),
        name: "测试",
        advancedChaptersText: "abc",
      }),
    ).toEqual({ ok: false, code: "advancedChaptersInvalid" })
    expect(
      helpers.updateForeshadowingInItems(items, "f3", {
        ...helpers.foreshadowingToFormDraft(items[2]),
        status: "abandoned",
      }),
    ).toEqual({ ok: false, code: "invalidTransition" })
    expect(helpers.deleteForeshadowingFromItems(items, "")).toEqual({ ok: false, code: "invalidId" })
  })

  it("智能整理：空结果提示、关闭面板、单条清理（删除噪声/废弃陈旧）与批量清理均经 saver 写盘", async () => {
    // 1. 无噪声且未陈旧的常规列表 -> 扫描后展示空态并可关闭
    tracker.loadForeshadowingTracker.mockResolvedValue(makeStore())
    const bumpSpy = vi.fn()
    wiki.state.bumpDataVersion = bumpSpy
    const saver = vi.fn<NonNullable<ForeshadowingPanelProps["saver"]>>().mockResolvedValue(undefined)
    const { rerender } = render(<ForeshadowingPanel saver={saver} />)
    await screen.findByText("玉牌")

    fireEvent.click(screen.getByTestId("foreshadowing-cleanup-btn"))
    expect(screen.getByTestId("foreshadowing-cleanup-panel")).toBeInTheDocument()
    expect(screen.getByTestId("foreshadowing-cleanup-empty")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("foreshadowing-cleanup-close"))
    expect(screen.queryByTestId("foreshadowing-cleanup-panel")).not.toBeInTheDocument()

    // 2. 含 1 条噪声 + 1 条陈旧（水位 30 >= plantedChapter 1 + 20）-> 单条逐一清理
    const makeCandidateStore = (): ForeshadowingStore => ({
      items: [
        {
          id: "n1",
          name: "主角即将触发高危区间",
          description: "",
          status: "planted",
          plantedChapter: 25,
          advancedChapters: [],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
        {
          id: "s1",
          name: "古井石碑",
          description: "碑文线索",
          status: "planted",
          plantedChapter: 1,
          advancedChapters: [],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
        {
          id: "ok1",
          name: "主线推进",
          description: "已回收主线",
          status: "resolved",
          plantedChapter: 3,
          resolvedChapter: 30,
          advancedChapters: [],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
      ],
      lastUpdated: "",
    })

    tracker.loadForeshadowingTracker.mockResolvedValue(makeCandidateStore())
    wiki.state.dataVersion = 1
    rerender(<ForeshadowingPanel saver={saver} />)
    await screen.findByText("古井石碑")

    fireEvent.click(screen.getByTestId("foreshadowing-cleanup-btn"))
    expect(screen.getByTestId("foreshadowing-cleanup-issue-noise:n1")).toBeInTheDocument()
    expect(screen.getByTestId("foreshadowing-cleanup-issue-stale:s1")).toBeInTheDocument()

    // 2a. 单条保存失败时不得误清除候选列表，且显示 saveError
    saver.mockRejectedValueOnce(new Error("cleanup write failed"))
    fireEvent.click(screen.getByTestId("foreshadowing-cleanup-apply-noise:n1"))
    await screen.findByTestId("foreshadowing-save-error")
    expect(screen.getByTestId("foreshadowing-cleanup-issue-noise:n1")).toBeInTheDocument()

    // 2b. 单条删除噪声成功：n1 被移除，stale:s1 保留
    fireEvent.click(screen.getByTestId("foreshadowing-cleanup-apply-noise:n1"))
    await waitFor(() => expect(saver).toHaveBeenCalledTimes(2))
    const afterDelete = saver.mock.calls[1][1]
    expect(afterDelete.items.map((item) => item.id)).toEqual(["s1", "ok1"])
    expect(screen.queryByTestId("foreshadowing-cleanup-issue-noise:n1")).not.toBeInTheDocument()
    expect(screen.getByTestId("foreshadowing-cleanup-issue-stale:s1")).toBeInTheDocument()

    // 2c. 单条废弃陈旧成功：s1 状态转为 abandoned，候选清空并展示空态提示
    fireEvent.click(screen.getByTestId("foreshadowing-cleanup-apply-stale:s1"))
    await waitFor(() => expect(saver).toHaveBeenCalledTimes(3))
    const afterAbandon = saver.mock.calls[2][1]
    expect(afterAbandon.items.find((item) => item.id === "s1")?.status).toBe("abandoned")
    await screen.findByTestId("foreshadowing-cleanup-empty")
    expect(bumpSpy).toHaveBeenCalledTimes(2)

    // 3. 批量一键清理：同时删除噪声并废弃陈旧，先验证失败兜底再验证成功
    tracker.loadForeshadowingTracker.mockResolvedValue(makeCandidateStore())
    wiki.state.dataVersion = 2
    rerender(<ForeshadowingPanel saver={saver} />)
    await screen.findByText("主角即将触发高危区间")

    fireEvent.click(screen.getByTestId("foreshadowing-cleanup-btn"))
    saver.mockRejectedValueOnce(new Error("bulk write failed"))
    fireEvent.click(screen.getByTestId("foreshadowing-cleanup-bulk-btn"))
    await screen.findByTestId("foreshadowing-save-error")
    expect(screen.getByTestId("foreshadowing-cleanup-bulk-btn")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("foreshadowing-cleanup-bulk-btn"))
    await waitFor(() => expect(saver).toHaveBeenCalledTimes(5))
    const afterBulk = saver.mock.calls[4][1]
    expect(afterBulk.items.map((item) => item.id)).toEqual(["s1", "ok1"])
    expect(afterBulk.items[0].status).toBe("abandoned")
    expect(screen.getByTestId("foreshadowing-cleanup-notice")).toHaveTextContent(
      'novel.foreshadowing.cleanup.bulkDone::{"deleted":1,"abandoned":1}',
    )
    expect(screen.queryByTestId("foreshadowing-cleanup-empty")).not.toBeInTheDocument()
  })

  it("resolved 与 abandoned 分组通过共享配置与 handleStartEdit 正常进入编辑并保存", async () => {
    let persisted = makeStore({
      items: [
        ...makeStore().items,
        {
          id: "f4",
          name: "旧符",
          description: "已废弃的线头",
          status: "abandoned",
          plantedChapter: 3,
          advancedChapters: [],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
      ],
    })
    tracker.loadForeshadowingTracker.mockImplementation(async () => ({
      items: persisted.items.map((item) => ({
        ...item,
        advancedChapters: [...item.advancedChapters],
        relatedCharacters: [...item.relatedCharacters],
        relatedEvents: [...item.relatedEvents],
      })),
      lastUpdated: persisted.lastUpdated,
    }))
    tracker.saveForeshadowingTracker.mockImplementation(async (_pp, nextStore) => {
      persisted = nextStore
    })

    render(<ForeshadowingPanel />)
    await screen.findByText("密信")

    // 编辑 resolved 分组条目 f3
    fireEvent.click(screen.getByTestId("foreshadowing-edit-f3"))
    expect(screen.getByTestId("foreshadowing-editor-form")).toBeInTheDocument()
    expect((screen.getByTestId("foreshadowing-form-name") as HTMLInputElement).value).toBe("密信")
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: "密信（已修订）" } })
    fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))
    await waitFor(() => expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(1))
    expect(persisted.items.find((i) => i.id === "f3")?.name).toBe("密信（已修订）")

    // 编辑 abandoned 分组条目 f4
    fireEvent.click(screen.getByTestId("foreshadowing-edit-f4"))
    expect(screen.getByTestId("foreshadowing-editor-form")).toBeInTheDocument()
    expect((screen.getByTestId("foreshadowing-form-name") as HTMLInputElement).value).toBe("旧符")
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: "旧符（复核）" } })
    fireEvent.click(screen.getByTestId("foreshadowing-form-submit"))
    await waitFor(() => expect(tracker.saveForeshadowingTracker).toHaveBeenCalledTimes(2))
    expect(persisted.items.find((i) => i.id === "f4")?.name).toBe("旧符（复核）")
  })
})
