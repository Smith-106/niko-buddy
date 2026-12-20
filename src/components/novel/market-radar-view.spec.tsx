// @vitest-environment jsdom
/**
 * market-radar-view.spec.tsx — MarketRadarView 完整交互与分支单测
 *
 * 覆盖：
 * 1. `loadMarketRadarSnapshot` 空项目 / 真实存储加载与热度降序映射；
 * 2. 公开 Feed 抓取、错误提示（如 401/403/429/CAPTCHA）与 `bumpDataVersion` 联动；
 * 3. 本地文本导入（JSON / Markdown / CSV / TSV，merge 与 replace 模式）；
 * 4. `useInContext` 开关切换、单条移除、清空全部、健康度合规/异常展示及读盘异常提示。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"
import {
  MarketRadarView,
  loadMarketRadarSnapshot,
  storeToMarketRadarSnapshot,
} from "./market-radar-view"

const novelMocks = vi.hoisted(() => ({
  loadMarketRadarStore: vi.fn(),
  fetchPublicMarketFeed: vi.fn(),
  importLocalMarketSignals: vi.fn(),
  setMarketRadarUseInContext: vi.fn(),
  removeMarketRadarSignal: vi.fn(),
  clearMarketRadarSignals: vi.fn(),
  getMarketRadarHealth: vi.fn(),
}))

const storeMocks = vi.hoisted(() => ({
  project: { path: "/tmp/store-proj" } as { path: string } | null,
  dataVersion: 0,
  bumpDataVersion: vi.fn(),
}))

vi.mock("@/lib/novel/export-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/export-kit")>()
  return {
    ...actual,
    loadMarketRadarStore: novelMocks.loadMarketRadarStore,
    fetchPublicMarketFeed: novelMocks.fetchPublicMarketFeed,
    importLocalMarketSignals: novelMocks.importLocalMarketSignals,
    setMarketRadarUseInContext: novelMocks.setMarketRadarUseInContext,
    removeMarketRadarSignal: novelMocks.removeMarketRadarSignal,
    clearMarketRadarSignals: novelMocks.clearMarketRadarSignals,
    getMarketRadarHealth: novelMocks.getMarketRadarHealth,
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: <T,>(selector: (state: typeof storeMocks) => T) => selector(storeMocks),
  }
})

setupDomGlobals()

function makeStore(overrides: Partial<Awaited<ReturnType<typeof novelMocks.loadMarketRadarStore>>> = {}) {
  return {
    schemaVersion: 1 as const,
    updatedAt: "2026-12-01T08:00:00.000Z",
    useInContext: false,
    sourceUrl: "https://example.com/rss.xml",
    signals: [
      {
        signalId: "sig-low",
        topic: "历史种田",
        heat: 65,
        sourceRef: "local:manual",
        origin: "local" as const,
      },
      {
        signalId: "sig-high",
        topic: "规则怪谈无限流",
        heat: 95,
        sourceRef: "https://example.com/post/1",
        origin: "feed" as const,
        note: "高讨论度",
      },
    ],
    artifact: {
      schemaVersion: 1 as const,
      generatorVersion: "market-radar-store/1",
      generatedAt: "2026-12-01T08:00:00.000Z",
      signals: [
        { signalId: "sig-low", topic: "历史种田", heat: 65, sourceRef: "local:manual" },
        { signalId: "sig-high", topic: "规则怪谈无限流", heat: 95, sourceRef: "https://example.com/post/1" },
      ],
      contentHash: "hash-1",
    },
    ...overrides,
  }
}

describe("MarketRadarView", () => {
  beforeEach(() => {
    storeMocks.project = { path: "/tmp/store-proj" }
    storeMocks.dataVersion = 0
    storeMocks.bumpDataVersion.mockReset()

    novelMocks.loadMarketRadarStore.mockReset()
    novelMocks.fetchPublicMarketFeed.mockReset()
    novelMocks.importLocalMarketSignals.mockReset()
    novelMocks.setMarketRadarUseInContext.mockReset()
    novelMocks.removeMarketRadarSignal.mockReset()
    novelMocks.clearMarketRadarSignals.mockReset()
    novelMocks.getMarketRadarHealth.mockReset()
    novelMocks.getMarketRadarHealth.mockImplementation((store) =>
      store.artifact
        ? {
            totalSignals: store.signals.length,
            missingProvenance: [],
            duplicates: [],
            conserved: true,
            status: "ok",
          }
        : null,
    )
  })

  afterEach(() => {
    cleanup()
  })

  it("loadMarketRadarSnapshot 处理空路径、未传参数与真实 store 排序映射", async () => {
    const omitted = await loadMarketRadarSnapshot()
    expect(omitted.reason).toBe("no_project")
    const missing = await loadMarketRadarSnapshot("")
    expect(missing).toMatchObject({
      connected: false,
      reason: "no_project",
      signals: [],
      health: null,
    })

    const filled = makeStore()
    novelMocks.loadMarketRadarStore.mockResolvedValueOnce(filled)
    const snap = await loadMarketRadarSnapshot("/tmp/proj-a")
    expect(novelMocks.loadMarketRadarStore).toHaveBeenCalledWith("/tmp/proj-a")
    expect(snap.connected).toBe(true)
    expect(snap.signals.map((s) => [s.rank, s.id])).toEqual([
      [1, "sig-high"],
      [2, "sig-low"],
    ])
    expect(snap.signals[0]?.note).toBe("高讨论度")

    const emptySnap = storeToMarketRadarSnapshot(makeStore({ signals: [], artifact: null }))
    expect(emptySnap.connected).toBe(false)
    expect(emptySnap.reason).toBe("empty")
  })

  it("无打开项目（含未传 projectPath prop 与空串）时提示选择项目且禁用动作按钮", async () => {
    storeMocks.project = null
    render(<MarketRadarView />)
    expect(await screen.findByTestId("market-radar-no-project")).toBeTruthy()
    expect(screen.getByTestId("market-radar-fetch-btn")).toBeDisabled()
    expect(screen.getByTestId("market-radar-import-merge")).toBeDisabled()

    cleanup()
    render(<MarketRadarView projectPath="" />)
    expect(await screen.findByTestId("market-radar-no-project")).toBeTruthy()
  })

  it("加载失败与非守恒异常状态显式渲染告警与健康提示", async () => {
    novelMocks.loadMarketRadarStore.mockRejectedValueOnce(new Error("corrupt json"))
    render(<MarketRadarView projectPath="/tmp/proj-a" />)
    const errEl = await screen.findByTestId("market-radar-error")
    expect(errEl.textContent).toContain("corrupt json")

    cleanup()

    novelMocks.loadMarketRadarStore.mockResolvedValueOnce(makeStore())
    novelMocks.getMarketRadarHealth.mockReturnValueOnce({
      totalSignals: 2,
      missingProvenance: ["sig-x"],
      duplicates: [],
      conserved: false,
      status: "violation",
    })
    render(<MarketRadarView />)
    const health = await screen.findByTestId("market-radar-health")
    expect(health.textContent).toContain("1")
  })

  it("支持公开 Feed 抓取、失败告警、本地导入（merge/replace）、开关切换与删除清空", async () => {
    const emptyStore = makeStore({ signals: [], artifact: null, sourceUrl: undefined, updatedAt: "" })
    const fetchedStore = makeStore({ useInContext: false })
    const importedStore = makeStore({
      signals: [
        ...fetchedStore.signals,
        {
          signalId: "sig-csv",
          topic: "赛博修仙",
          heat: 89,
          sourceRef: "local:manual-import",
          origin: "local" as const,
        },
      ],
    })
    const toggledStore = makeStore({ ...importedStore, useInContext: true })
    const afterRemoveStore = makeStore({
      ...toggledStore,
      signals: toggledStore.signals.filter((s) => s.signalId !== "sig-csv"),
    })
    const clearedStore = makeStore({ ...toggledStore, signals: [], artifact: null })

    novelMocks.loadMarketRadarStore.mockResolvedValueOnce(emptyStore)
    novelMocks.fetchPublicMarketFeed
      .mockRejectedValueOnce(new Error("公开源返回 HTTP 403"))
      .mockResolvedValueOnce(fetchedStore)
    novelMocks.importLocalMarketSignals.mockResolvedValue(importedStore)
    novelMocks.setMarketRadarUseInContext.mockResolvedValueOnce(toggledStore)
    novelMocks.removeMarketRadarSignal.mockResolvedValueOnce(afterRemoveStore)
    novelMocks.clearMarketRadarSignals.mockResolvedValueOnce(clearedStore)

    render(<MarketRadarView projectPath="/tmp/proj-a" />)
    expect(await screen.findByTestId("market-radar-empty")).toBeTruthy()

    // 公开抓取失败显式报错
    fireEvent.change(screen.getByTestId("market-radar-feed-url"), {
      target: { value: "https://example.com/403" },
    })
    fireEvent.click(screen.getByTestId("market-radar-fetch-btn"))
    expect((await screen.findByTestId("market-radar-error")).textContent).toContain("HTTP 403")

    // 公开抓取成功渲染列表与健康状态，并 bumpDataVersion
    fireEvent.change(screen.getByTestId("market-radar-feed-url"), {
      target: { value: "https://example.com/rss.xml" },
    })
    fireEvent.click(screen.getByTestId("market-radar-fetch-btn"))
    expect(await screen.findByTestId("market-radar-signal-sig-high")).toBeTruthy()
    expect(screen.getByTestId("market-radar-health").textContent).toContain("2")
    expect(screen.getByTestId("market-radar-updated-at")).toBeTruthy()
    expect(storeMocks.bumpDataVersion).toHaveBeenCalledTimes(1)

    // 本地导入（merge & replace）
    fireEvent.change(screen.getByTestId("market-radar-format"), { target: { value: "csv" } })
    fireEvent.change(screen.getByTestId("market-radar-import-text"), {
      target: { value: "赛博修仙,89,local:manual-import" },
    })
    fireEvent.click(screen.getByTestId("market-radar-import-merge"))
    await waitFor(() => {
      expect(novelMocks.importLocalMarketSignals).toHaveBeenCalledWith(
        "/tmp/proj-a",
        "赛博修仙,89,local:manual-import",
        "csv",
        { mode: "merge" },
      )
    })
    expect(await screen.findByTestId("market-radar-signal-sig-csv")).toBeTruthy()

    fireEvent.change(screen.getByTestId("market-radar-import-text"), {
      target: { value: "- 新榜单" },
    })
    fireEvent.change(screen.getByTestId("market-radar-format"), { target: { value: "markdown" } })
    fireEvent.click(screen.getByTestId("market-radar-import-replace"))
    await waitFor(() => {
      expect(novelMocks.importLocalMarketSignals).toHaveBeenCalledWith(
        "/tmp/proj-a",
        "- 新榜单",
        "markdown",
        { mode: "replace" },
      )
    })

    // 切换 useInContext 开关
    fireEvent.click(screen.getByTestId("market-radar-use-in-context"))
    await waitFor(() => {
      expect(novelMocks.setMarketRadarUseInContext).toHaveBeenCalledWith("/tmp/proj-a", true)
    })

    // 删除单条信号
    fireEvent.click(screen.getByTestId("market-radar-remove-sig-csv"))
    await waitFor(() => {
      expect(novelMocks.removeMarketRadarSignal).toHaveBeenCalledWith("/tmp/proj-a", "sig-csv")
      expect(screen.queryByTestId("market-radar-signal-sig-csv")).toBeNull()
    })

    // 清空全部信号
    fireEvent.click(screen.getByTestId("market-radar-clear-btn"))
    expect(await screen.findByTestId("market-radar-empty")).toBeTruthy()
    expect(novelMocks.clearMarketRadarSignals).toHaveBeenCalledWith("/tmp/proj-a")
  })

  it("组件在异步加载未完成时卸载不触发状态写入且捕获非 Error 异常文案", async () => {
    let rejectLoad!: (reason?: unknown) => void
    novelMocks.loadMarketRadarStore.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectLoad = reject
        }),
    )
    const { unmount } = render(<MarketRadarView projectPath="/tmp/proj-unmount" />)
    unmount()
    rejectLoad("raw string failure")
    await Promise.resolve()

    novelMocks.loadMarketRadarStore.mockRejectedValueOnce("non-error failure")
    render(<MarketRadarView projectPath="/tmp/proj-err" />)
    expect((await screen.findByTestId("market-radar-error")).textContent).toContain("non-error failure")

    cleanup()

    let resolveLoad!: (val: ReturnType<typeof makeStore>) => void
    novelMocks.loadMarketRadarStore.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve
        }),
    )
    const mounted = render(<MarketRadarView projectPath="/tmp/proj-resolve-unmount" />)
    mounted.unmount()
    resolveLoad(makeStore())
    await Promise.resolve()

    // busy 状态标签（fetching / importing）覆盖
    let resolveFetch!: (val: ReturnType<typeof makeStore>) => void
    let resolveImport!: (val: ReturnType<typeof makeStore>) => void
    novelMocks.loadMarketRadarStore.mockResolvedValueOnce(makeStore({ signals: [], artifact: null }))
    novelMocks.fetchPublicMarketFeed.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
    )
    novelMocks.importLocalMarketSignals.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve
        }),
    )

    render(<MarketRadarView projectPath="/tmp/proj-busy" />)
    await screen.findByTestId("market-radar-empty")

    fireEvent.change(screen.getByTestId("market-radar-feed-url"), {
      target: { value: "https://example.com/rss.xml" },
    })
    fireEvent.click(screen.getByTestId("market-radar-fetch-btn"))
    expect(screen.getByTestId("market-radar-fetch-btn").textContent).toContain("抓取中")
    resolveFetch(makeStore())
    await screen.findByTestId("market-radar-signal-sig-high")

    fireEvent.change(screen.getByTestId("market-radar-import-text"), {
      target: { value: "- 新条目" },
    })
    fireEvent.click(screen.getByTestId("market-radar-import-merge"))
    expect(screen.getByTestId("market-radar-import-merge").textContent).toContain("导入中")
    resolveImport(makeStore())
    await waitFor(() => {
      expect(screen.getByTestId("market-radar-import-merge")).not.toBeDisabled()
    })
  })

  it("本地导入传递 trimmed sourceRefInput 作为 defaultSourceRef，全空白时省略", async () => {
    novelMocks.loadMarketRadarStore.mockResolvedValueOnce(makeStore({ signals: [], artifact: null }))
    novelMocks.importLocalMarketSignals.mockResolvedValue(makeStore())

    render(<MarketRadarView projectPath="/tmp/proj-ref" />)
    await screen.findByTestId("market-radar-empty")

    fireEvent.change(screen.getByTestId("market-radar-import-text"), {
      target: { value: "- 仙侠日常" },
    })
    fireEvent.change(screen.getByTestId("market-radar-source-ref"), {
      target: { value: "  local:qidian-top  " },
    })
    fireEvent.click(screen.getByTestId("market-radar-import-merge"))

    await waitFor(() => {
      expect(novelMocks.importLocalMarketSignals).toHaveBeenCalledWith(
        "/tmp/proj-ref",
        "- 仙侠日常",
        "markdown",
        { mode: "merge", defaultSourceRef: "local:qidian-top" },
      )
    })

    novelMocks.importLocalMarketSignals.mockClear()
    fireEvent.change(screen.getByTestId("market-radar-import-text"), {
      target: { value: "- 历史悬疑" },
    })
    fireEvent.change(screen.getByTestId("market-radar-source-ref"), {
      target: { value: "   " },
    })
    fireEvent.click(screen.getByTestId("market-radar-import-merge"))

    await waitFor(() => {
      expect(novelMocks.importLocalMarketSignals).toHaveBeenCalledWith(
        "/tmp/proj-ref",
        "- 历史悬疑",
        "markdown",
        { mode: "merge" },
      )
    })
  })

  it("切换项目重置 feedUrl/importText/sourceRef/actionError 并丢弃旧项目迟到异步结果（STD-W4-07）", async () => {
    const storeA = makeStore({ sourceUrl: "https://a.example/rss.xml" })
    const storeB = makeStore({
      signals: [],
      artifact: null,
      sourceUrl: undefined,
    })

    let resolveStaleFetch!: (val: ReturnType<typeof makeStore>) => void
    novelMocks.loadMarketRadarStore
      .mockResolvedValueOnce(storeA)
      .mockResolvedValueOnce(storeB)
    novelMocks.importLocalMarketSignals.mockRejectedValueOnce(new Error("项目A导入失败"))
    novelMocks.fetchPublicMarketFeed.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleFetch = resolve
        }),
    )

    const { rerender } = render(<MarketRadarView projectPath="/tmp/proj-a" />)
    await screen.findByTestId("market-radar-signal-sig-high")
    expect((screen.getByTestId("market-radar-feed-url") as HTMLInputElement).value).toBe(
      "https://a.example/rss.xml",
    )

    fireEvent.change(screen.getByTestId("market-radar-import-text"), {
      target: { value: "- 待导入草稿" },
    })
    fireEvent.change(screen.getByTestId("market-radar-source-ref"), {
      target: { value: "local:proj-a" },
    })
    fireEvent.click(screen.getByTestId("market-radar-import-merge"))
    expect(await screen.findByTestId("market-radar-error")).toHaveTextContent("项目A导入失败")

    // 启动项目 A 的异步抓取，在返回前切到项目 B（sourceUrl 为 undefined）
    fireEvent.click(screen.getByTestId("market-radar-fetch-btn"))
    rerender(<MarketRadarView projectPath="/tmp/proj-b" />)

    await screen.findByTestId("market-radar-empty")
    expect((screen.getByTestId("market-radar-feed-url") as HTMLInputElement).value).toBe("")
    expect((screen.getByTestId("market-radar-import-text") as HTMLTextAreaElement).value).toBe("")
    expect((screen.getByTestId("market-radar-source-ref") as HTMLInputElement).value).toBe("")
    expect(screen.queryByTestId("market-radar-error")).toBeNull()
    expect(screen.queryByTestId("market-radar-signal-sig-high")).toBeNull()

    // 项目 A 抓取迟到完成：不得覆盖项目 B 的空态，也不得触发 bumpDataVersion
    resolveStaleFetch(storeA)
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.getByTestId("market-radar-empty")).toBeInTheDocument()
    expect(screen.queryByTestId("market-radar-signal-sig-high")).toBeNull()
    expect(storeMocks.bumpDataVersion).not.toHaveBeenCalled()

    // 再切到项目 C，验证迟到的 loadMarketRadarStore(proj-c) 在切回 proj-d 后被丢弃
    let rejectStaleLoad!: (err: unknown) => void
    novelMocks.loadMarketRadarStore
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectStaleLoad = reject
          }),
      )
      .mockResolvedValueOnce(storeB)

    rerender(<MarketRadarView projectPath="/tmp/proj-c" />)
    rerender(<MarketRadarView projectPath="/tmp/proj-d" />)
    await screen.findByTestId("market-radar-empty")

    rejectStaleLoad(new Error("proj-c stale load error"))
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByTestId("market-radar-error")).toBeNull()
    expect(screen.getByTestId("market-radar-empty")).toBeInTheDocument()
  })

  it("切换 activeProjectPath 后在目标项目加载完成前立即清空旧快照，不遗留旧数据或跨项目清空按钮", async () => {
    const storeA = makeStore({
      signals: [
        {
          signalId: "sig-a",
          topic: "项目A专属热点",
          heat: 95,
          sourceRef: "https://a.example/rss.xml",
          origin: "feed" as const,
        },
      ],
      updatedAt: "2026-12-01T00:00:00.000Z",
      useInContext: true,
    })
    let resolveLoadB!: (val: ReturnType<typeof makeStore>) => void
    novelMocks.loadMarketRadarStore
      .mockResolvedValueOnce(storeA)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLoadB = resolve
          }),
      )

    const { rerender } = render(<MarketRadarView projectPath="/tmp/proj-a-win" />)
    await screen.findByTestId("market-radar-signal-sig-a")
    expect(screen.getByTestId("market-radar-clear-btn")).not.toBeDisabled()

    rerender(<MarketRadarView projectPath="/tmp/proj-b-win" />)
    // 切换后目标项目仍在 loading：旧列表、清空按钮与 health 横幅立即消失，勾选态复位且禁用
    expect(screen.getByTestId("market-radar-skeleton")).toBeInTheDocument()
    expect(screen.queryByTestId("market-radar-signal-sig-a")).toBeNull()
    expect(screen.queryByTestId("market-radar-clear-btn")).toBeNull()
    expect(screen.queryByTestId("market-radar-health")).toBeNull()
    const useInCtx = screen.getByTestId("market-radar-use-in-context") as HTMLInputElement
    expect(useInCtx.checked).toBe(false)
    expect(useInCtx).toBeDisabled()

    resolveLoadB(makeStore({ signals: [], artifact: null }))
    await screen.findByTestId("market-radar-empty")
  })
})
