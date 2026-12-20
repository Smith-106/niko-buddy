// @vitest-environment jsdom
/**
 * PlotgridView — 情节线×章节矩阵（F-010）。
 * 覆盖：无项目、加载骨架、单情节线单元格参与标记、多情节线、空矩阵、
 * 有情节线无章节、图例渲染、derivePlotlineParticipation 派生纯逻辑。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { Foreshadowing } from "@/lib/novel/memory"
import { derivePlotlineParticipation, derivePlotlineRows } from "./plotgrid-view"
import { PlotgridSubwayMap, deriveStoryThreadSixState } from "./plotgrid-subway-map"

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
    setSelectedFile: vi.fn<(path: string | null) => void>(),
  },
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: (selector: (s: typeof wiki.state) => unknown) => selector(wiki.state),
    
  }
})

const ingest = vi.hoisted(() => ({
  listSnapshots: vi.fn<(projectPath: string) => Promise<number[]>>(async () => []),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
      listSnapshots: ingest.listSnapshots,
    
  }
})

const tracker = vi.hoisted(() => ({
  loadForeshadowingTracker: vi.fn<(projectPath: string) => Promise<{ items: Foreshadowing[]; lastUpdated: string }>>(async () => ({ items: [], lastUpdated: "" })),
}))

const chapterFile = vi.hoisted(() => ({
  findChapterFileByNumber: vi.fn<(projectPath: string, chapterNumber: number) => Promise<string | null>>(async () => null),
}))

vi.mock("@/lib/novel/chapter/chapter-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter/chapter-utils")>()
  return {
    ...actual,
      findChapterFileByNumber: chapterFile.findChapterFileByNumber,
    
  }
})

vi.mock("@/lib/novel/planning/foreshadowing-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning/foreshadowing-tracker")>()
  return {
    ...actual,
      loadForeshadowingTracker: tracker.loadForeshadowingTracker,
    
  }
})

import { PlotgridView } from "./plotgrid-view"

function foreshadowing(overrides: Partial<Foreshadowing>): Foreshadowing {
  return {
    id: "f1",
    name: "玉佩之谜",
    description: "",
    status: "planted",
    plantedChapter: 2,
    advancedChapters: [],
    relatedCharacters: [],
    relatedEvents: [],
    notes: "",
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  wiki.state.project = { id: "p1", name: "Novel", path: "E:/Novel" }
  wiki.state.dataVersion = 0
  ingest.listSnapshots.mockResolvedValue([])
  tracker.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
  chapterFile.findChapterFileByNumber.mockResolvedValue(null)
})

afterEach(() => cleanup())

describe("PlotgridView", () => {
  it("renders nothing when no project is open", () => {
    wiki.state.project = null
    render(<PlotgridView />)
    expect(tracker.loadForeshadowingTracker).not.toHaveBeenCalled()
    expect(screen.queryByText("novel.plotgrid.title")).not.toBeInTheDocument()
  })

  it("shows the loading skeleton while fetching", async () => {
    let resolve!: (v: { items: Foreshadowing[]; lastUpdated: string }) => void
    tracker.loadForeshadowingTracker.mockImplementationOnce(() => new Promise((res) => { resolve = res }))
    render(<PlotgridView />)
    expect(screen.getByRole("status")).toBeInTheDocument()
    resolve({ items: [], lastUpdated: "" })
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument())
  })

  it("renders a single plotline with participation marks across chapter columns", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue({
      items: [foreshadowing({ plantedChapter: 2, advancedChapters: [3], resolvedChapter: 5 })],
      lastUpdated: "",
    })
    ingest.listSnapshots.mockResolvedValue([1, 2, 3, 4, 5])

    render(<PlotgridView />)
    expect(await screen.findByText("novel.plotgrid.title")).toBeInTheDocument()
    expect(tracker.loadForeshadowingTracker).toHaveBeenCalledWith("E:/Novel")
    expect(document.querySelector("[data-plotgrid-matrix]")).toBeTruthy()

    // 列头：第1..5章
    for (let ch = 1; ch <= 5; ch++) {
      expect(screen.getByText(`novel.plotgrid.chapterShort::{"num":${ch}}`)).toBeInTheDocument()
    }
    // 行名
    expect(screen.getByText("玉佩之谜")).toBeInTheDocument()
    // 单元格参与标记
    const mark = (ch: number) =>
      document.querySelector(`[data-plotgrid-cell="f1:${ch}"]`)?.getAttribute("data-plotgrid-mark")
    expect(mark(2)).toBe("planted")
    expect(mark(3)).toBe("advanced")
    expect(mark(4)).toBe("")
    expect(mark(5)).toBe("resolved")
  })

  it("renders multiple plotlines as multiple rows", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue({
      items: [
        foreshadowing({ id: "f1", name: "线一" }),
        foreshadowing({ id: "f2", name: "线二", status: "advanced", plantedChapter: 1 }),
        foreshadowing({ id: "f3", name: "线三", status: "resolved", plantedChapter: 2, resolvedChapter: 4 }),
      ],
      lastUpdated: "",
    })
    ingest.listSnapshots.mockResolvedValue([1, 2, 3, 4])

    render(<PlotgridView />)
    await screen.findByText("novel.plotgrid.title")
    expect(screen.getByText("线一")).toBeInTheDocument()
    expect(screen.getByText("线二")).toBeInTheDocument()
    expect(screen.getByText("线三")).toBeInTheDocument()
    const rows = document.querySelectorAll("[data-plotgrid-matrix] tbody tr")
    expect(rows.length).toBe(3)
  })

  it("shows the empty state when there are no plotlines", async () => {
    ingest.listSnapshots.mockResolvedValue([1, 2])
    render(<PlotgridView />)
    expect(await screen.findByText("novel.plotgrid.noData")).toBeInTheDocument()
    expect(screen.getByText("novel.plotgrid.noDataHint")).toBeInTheDocument()
    expect(document.querySelector("[data-plotgrid-matrix]")).toBeNull()
  })

  it("shows the no-chapters state when plotlines exist but snapshots are absent", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue({
      items: [foreshadowing({})],
      lastUpdated: "",
    })
    render(<PlotgridView />)
    expect(await screen.findByText("novel.plotgrid.noChapters")).toBeInTheDocument()
    expect(screen.getByText("novel.plotgrid.noChaptersHint")).toBeInTheDocument()
  })

  it("renders the legend when rows exist and filters outline snapshot columns", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue({
      items: [foreshadowing({})],
      lastUpdated: "",
    })
    ingest.listSnapshots.mockResolvedValue([-1, 2])
    render(<PlotgridView />)
    await screen.findByText("novel.plotgrid.title")
    // 图例三项 + 行状态徽标（planted 状态行复用同一标签）
    expect(screen.getAllByText("novel.foreshadowing.planted").length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText("novel.foreshadowing.advanced").length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText("novel.foreshadowing.resolved").length).toBeGreaterThanOrEqual(1)
    // outline 负号列被过滤，仅剩第2章
    expect(screen.queryByText(`novel.plotgrid.chapterShort::{"num":-1}`)).not.toBeInTheDocument()
    expect(screen.getByText(`novel.plotgrid.chapterShort::{"num":2}`)).toBeInTheDocument()
  })

  it("falls back to empty data when loading fails", async () => {
    tracker.loadForeshadowingTracker.mockRejectedValue(new Error("boom"))
    render(<PlotgridView />)
    expect(await screen.findByText("novel.plotgrid.noData")).toBeInTheDocument()
  })

  it("refetches when dataVersion changes", async () => {
    const { rerender } = render(<PlotgridView />)
    await waitFor(() => expect(tracker.loadForeshadowingTracker).toHaveBeenCalledTimes(1))
    wiki.state.dataVersion = 1
    rerender(<PlotgridView />)
    await waitFor(() => expect(tracker.loadForeshadowingTracker).toHaveBeenCalledTimes(2))
  })

  it("opens the chapter file when a participation cell is clicked", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue({
      items: [foreshadowing({ id: "f1", name: "玉佩之谜", plantedChapter: 2 })],
      lastUpdated: "",
    })
    ingest.listSnapshots.mockResolvedValue([1, 2])
    chapterFile.findChapterFileByNumber.mockResolvedValue("E:/Novel/wiki/chapters/第2章.md")
    render(<PlotgridView />)
    await screen.findByText("玉佩之谜")
    const button = document.querySelector('[data-plotgrid-cell="f1:2"] button')
    expect(button).not.toBeNull()
    fireEvent.click(button as HTMLElement)
    await waitFor(() =>
      expect(chapterFile.findChapterFileByNumber).toHaveBeenCalledWith("E:/Novel", 2),
    )
    expect(wiki.state.setSelectedFile).toHaveBeenCalledWith("E:/Novel/wiki/chapters/第2章.md")
  })

  it("does not select a file when the chapter has no file yet", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue({
      items: [foreshadowing({ id: "f1", name: "玉佩之谜", plantedChapter: 2 })],
      lastUpdated: "",
    })
    ingest.listSnapshots.mockResolvedValue([1, 2])
    chapterFile.findChapterFileByNumber.mockResolvedValue(null)
    render(<PlotgridView />)
    await screen.findByText("玉佩之谜")
    fireEvent.click(document.querySelector('[data-plotgrid-cell="f1:2"] button') as HTMLElement)
    await waitFor(() =>
      expect(chapterFile.findChapterFileByNumber).toHaveBeenCalledWith("E:/Novel", 2),
    )
    expect(wiki.state.setSelectedFile).not.toHaveBeenCalled()
  })

  it("filters chapter columns through the range inputs", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue({
      items: [foreshadowing({ id: "f1", name: "玉佩之谜", plantedChapter: 1, advancedChapters: [2, 3] })],
      lastUpdated: "",
    })
    ingest.listSnapshots.mockResolvedValue([1, 2, 3])
    render(<PlotgridView />)
    await screen.findByText("玉佩之谜")
    const chapterHeader = (ch: number) =>
      screen.queryByText(`novel.plotgrid.chapterShort::{"num":${ch}}`)
    expect(chapterHeader(1)).toBeInTheDocument()
    expect(chapterHeader(3)).toBeInTheDocument()
    // 起 ≥ 2：第 1 章列消失，其余保留。
    fireEvent.change(screen.getByPlaceholderText("1"), { target: { value: "2" } })
    expect(chapterHeader(1)).toBeNull()
    expect(chapterHeader(2)).toBeInTheDocument()
    // 止 ≤ 2：第 3 章列也消失，仅剩第 2 章。
    fireEvent.change(screen.getByPlaceholderText("∞"), { target: { value: "2" } })
    expect(chapterHeader(3)).toBeNull()
    expect(chapterHeader(2)).toBeInTheDocument()
    // 参与单元格随列过滤：f1:1 按钮消失，f1:2 保留。
    expect(document.querySelector('[data-plotgrid-cell="f1:1"] button')).toBeNull()
    expect(document.querySelector('[data-plotgrid-cell="f1:2"] button')).not.toBeNull()
  })

  it("ignores a stale fetch that resolves after dataVersion changes", async () => {
    let resolveStale!: (value: { items: Foreshadowing[]; lastUpdated: string }) => void
    tracker.loadForeshadowingTracker.mockImplementationOnce(
      () => new Promise((resolve) => { resolveStale = resolve }),
    )
    tracker.loadForeshadowingTracker.mockResolvedValue({
      items: [foreshadowing({ id: "fresh", name: "新线", plantedChapter: 1 })],
      lastUpdated: "",
    })
    ingest.listSnapshots.mockResolvedValue([1])
    const { rerender } = render(<PlotgridView />)
    // 旧请求飞行中切换 dataVersion：旧 effect 清理（cancelled），新请求启动。
    wiki.state.dataVersion = 1
    rerender(<PlotgridView />)
    resolveStale({ items: [foreshadowing({ id: "stale", name: "旧线", plantedChapter: 1 })], lastUpdated: "" })
    await screen.findByText("新线")
    // 旧请求后到：结果被丢弃，不覆盖新数据。
    expect(screen.queryByText("旧线")).toBeNull()
    expect(tracker.loadForeshadowingTracker).toHaveBeenCalledTimes(2)
  })

  it("renders an abandoned-status row without a status badge token", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue({
      items: [foreshadowing({ id: "ab", name: "废线", status: "abandoned", plantedChapter: 1 })],
      lastUpdated: "",
    })
    ingest.listSnapshots.mockResolvedValue([1])
    render(<PlotgridView />)
    await screen.findByText("废线")
    // STATUS_BADGE 无 abandoned 键：徽标回退为空修饰（不编造颜色 token）。
    const badge = document.querySelector("[data-plotgrid-matrix] tbody tr td span.shrink-0")
    expect(badge).not.toBeNull()
    expect(badge?.className).not.toContain("bg-")
  })
})

describe("derivePlotlineParticipation — 派生纯逻辑", () => {
  it("derives planted + advanced + resolved cells sorted by chapter", () => {
    expect(
      derivePlotlineParticipation({ plantedChapter: 3, advancedChapters: [5, 4], resolvedChapter: 8 }),
    ).toEqual([
      { chapterNumber: 3, mark: "planted" },
      { chapterNumber: 4, mark: "advanced" },
      { chapterNumber: 5, mark: "advanced" },
      { chapterNumber: 8, mark: "resolved" },
    ])
  })

  it("dedupes advanced chapters equal to the planted chapter", () => {
    expect(
      derivePlotlineParticipation({ plantedChapter: 2, advancedChapters: [2, 3] }),
    ).toEqual([
      { chapterNumber: 2, mark: "planted" },
      { chapterNumber: 3, mark: "advanced" },
    ])
  })

  it("dedupes resolved chapter already present as advanced", () => {
    expect(
      derivePlotlineParticipation({ plantedChapter: 1, advancedChapters: [4], resolvedChapter: 4 }),
    ).toEqual([
      { chapterNumber: 1, mark: "planted" },
      { chapterNumber: 4, mark: "advanced" },
    ])
  })

  it("omits resolved cell when resolvedChapter is undefined", () => {
    expect(
      derivePlotlineParticipation({ plantedChapter: 1, advancedChapters: [] }),
    ).toEqual([{ chapterNumber: 1, mark: "planted" }])
  })
})

describe("derivePlotlineRows — 派生纯逻辑", () => {
  it("maps foreshadowing items to plotline rows", () => {
    const rows = derivePlotlineRows([
      foreshadowing({ id: "a", name: "甲", plantedChapter: 1 }),
      foreshadowing({ id: "b", name: "乙", status: "resolved", plantedChapter: 2, resolvedChapter: 3 }),
    ])
    expect(rows.map((r) => r.id)).toEqual(["a", "b"])
    expect(rows[0].participation).toEqual([{ chapterNumber: 1, mark: "planted" }])
    expect(rows[1].participation).toEqual([
      { chapterNumber: 2, mark: "planted" },
      { chapterNumber: 3, mark: "resolved" },
    ])
  })
})

describe("MOD-12 PlotgridSubwayMap 情节线地铁图与 Story Threads 6 态", () => {
  it("deriveStoryThreadSixState 精确映射 Story Threads 6 态", () => {
    const chapters = [1, 2, 3, 4, 5]
    expect(deriveStoryThreadSixState({ id: "1", name: "a", status: "planted", participation: [{ chapterNumber: 5, mark: "planted" }] }, chapters)).toBe("planted")
    expect(deriveStoryThreadSixState({ id: "2", name: "b", status: "planted", participation: [{ chapterNumber: 1, mark: "planted" }] }, chapters)).toBe("foreshadowed")
    expect(deriveStoryThreadSixState({ id: "3", name: "c", status: "advanced", participation: [{ chapterNumber: 2, mark: "planted" }] }, chapters)).toBe("advanced")
    expect(deriveStoryThreadSixState({ id: "4", name: "d", status: "advanced", participation: [{ chapterNumber: 1, mark: "planted" }, { chapterNumber: 5, mark: "advanced" }] }, chapters)).toBe("active")
    expect(deriveStoryThreadSixState({ id: "5", name: "e", status: "planted", participation: [{ chapterNumber: 1, mark: "planted" }, { chapterNumber: 5, mark: "advanced" }] }, chapters)).toBe("cliffhanger")
    expect(deriveStoryThreadSixState({ id: "6", name: "f", status: "resolved", participation: [{ chapterNumber: 1, mark: "planted" }, { chapterNumber: 4, mark: "resolved" }] }, chapters)).toBe("resolved")
  })

  it("切换地铁图视图：渲染 SVG 轨道、交汇枢纽、6 态徽章，点击站点打开对应章节", async () => {
    tracker.loadForeshadowingTracker.mockResolvedValue({
      items: [
        foreshadowing({ id: "f1", name: "玉佩之谜", status: "planted", plantedChapter: 1, advancedChapters: [3] }),
        foreshadowing({ id: "f2", name: "密信线索", status: "resolved", plantedChapter: 1, advancedChapters: [2], resolvedChapter: 4 }),
      ],
      lastUpdated: "",
    })
    ingest.listSnapshots.mockResolvedValue([1, 2, 3, 4])
    chapterFile.findChapterFileByNumber.mockResolvedValue("E:/Novel/wiki/chapters/ch3.md")

    render(<PlotgridView />)
    await screen.findByText("玉佩之谜")

    fireEvent.click(screen.getByTestId("plotgrid-mode-subway"))
    expect(screen.getByTestId("plotgrid-subway-map")).toBeTruthy()
    expect(screen.getByTestId("plotgrid-subway-svg")).toBeTruthy()
    expect(screen.getByTestId("plotgrid-subway-legend")).toBeTruthy()
    expect(screen.getByTestId("subway-legend-foreshadowed")).toBeTruthy()
    expect(screen.getByTestId("subway-legend-cliffhanger")).toBeTruthy()
    // 第1章有两条线同时经过 → 交汇枢纽存在
    expect(screen.getByTestId("subway-hub-1")).toBeTruthy()
    expect(screen.getByTestId("subway-thread-badge-f2").getAttribute("data-thread-state")).toBe("resolved")

    fireEvent.click(screen.getByTestId("subway-station-f1-3"))
    await waitFor(() => expect(chapterFile.findChapterFileByNumber).toHaveBeenCalledWith("E:/Novel", 3))
    expect(wiki.state.setSelectedFile).toHaveBeenCalledWith("E:/Novel/wiki/chapters/ch3.md")

    // 可切回矩阵表格
    fireEvent.click(screen.getByTestId("plotgrid-mode-matrix"))
    expect(document.querySelector("[data-plotgrid-matrix]")).toBeTruthy()
  })

  it("PlotgridSubwayMap 对乱序/重复章节 participation 升序连线且无重复 key 告警", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const onOpenChapter = vi.fn()
    render(
      <PlotgridSubwayMap
        chapters={[1, 2, 3, 5]}
        onOpenChapter={onOpenChapter}
        rows={[
          {
            id: "unsorted-dup",
            name: "乱序重复线",
            status: "planted",
            participation: [
              { chapterNumber: 5, mark: "resolved" },
              { chapterNumber: 2, mark: "planted" },
              { chapterNumber: 2, mark: "advanced" },
            ],
          },
        ]}
      />,
    )

    const lane = screen.getByTestId("subway-lane-unsorted-dup")
    const paths = [...lane.querySelectorAll("path")]
    expect(paths).toHaveLength(2)
    // 升序排序后首段 x1===x2 (2->2)，末段 x1<x2 (2->5)，不会出现反向连线
    const parseEndpoints = (d: string) => {
      const nums = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
      return { startX: nums[0], endX: nums[nums.length - 2] }
    }
    const seg0 = parseEndpoints(paths[0].getAttribute("d") ?? "")
    const seg1 = parseEndpoints(paths[1].getAttribute("d") ?? "")
    expect(seg0.startX).toBeLessThanOrEqual(seg0.endX)
    expect(seg1.startX).toBeLessThan(seg1.endX)
    // 乱序 participation 下 max(chapterNumber)=5 >= lastVisible(5) → cliffhanger
    expect(screen.getByTestId("subway-thread-badge-unsorted-dup").getAttribute("data-thread-state")).toBe("cliffhanger")
    expect(screen.getAllByTestId("subway-station-unsorted-dup-2")).toHaveLength(2)

    const keyWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((a) => typeof a === "string" && a.includes("same key")),
    )
    expect(keyWarnings).toEqual([])
    errorSpy.mockRestore()
  })
})
