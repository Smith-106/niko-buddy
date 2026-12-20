/**
 * module-heatmap-view.spec — 运动热力图视图（jsdom）。
 * 覆盖：统计条渲染 / 主链泳道渲染 / 未接线清单 / 节点下钻 / 支撑泳道折叠切换 /
 * 会话日志与调用热度着色。
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ModuleAtlas } from "@/lib/novel/tools"
import { ModuleHeatmapDrill } from "./module-heatmap-drill"
import { heatBackgroundStyle } from "./module-heatmap-helpers"

const mocks = vi.hoisted(() => ({
  writeFile: vi.fn(async () => undefined),
  // B8：快照盘写走原子命令（temp+fsync+rename），视图侧同样不能触达非原子 writeFile。
  writeFileAtomic: vi.fn(async () => undefined),
  readFile: vi.fn(async () => ""),
  createDirectory: vi.fn(async () => undefined),
}))

const mockAtlas = vi.hoisted(() => ({
  value: null as ModuleAtlas | null,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, ...mocks }
})

vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  const currentAtlas = () => mockAtlas.value ?? actual.MODULE_ATLAS
  const MODULE_ATLAS = new Proxy({} as ModuleAtlas, {
    get: (_target, prop) => Reflect.get(currentAtlas(), prop),
    has: (_target, prop) => Reflect.has(currentAtlas(), prop),
    ownKeys: () => Reflect.ownKeys(currentAtlas()),
    getOwnPropertyDescriptor: (_target, prop) => {
      const desc = Reflect.getOwnPropertyDescriptor(currentAtlas(), prop)
      return desc ? { ...desc, configurable: true } : undefined
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(currentAtlas()),
  })
  return { ...actual, MODULE_ATLAS }
})

const { ModuleHeatmapView } = await import("./module-heatmap-view")
const { recordModuleHit, setModuleHeatSink, MODULE_ATLAS, moduleLabel, listUnwiredModules } =
  await import("@/lib/novel/tools")
const { useModuleHeatStore } = await import("@/stores/module-heat-store")

beforeEach(() => {
  mockAtlas.value = null
  setModuleHeatSink(null)
  useModuleHeatStore.getState().reset()
  useModuleHeatStore.setState({ installed: false })
  mocks.readFile.mockClear()
  mocks.writeFile.mockClear()
  mocks.writeFileAtomic.mockClear()
  mocks.createDirectory.mockClear()
})

afterEach(() => {
  cleanup()
  mockAtlas.value = null
})

describe("ModuleHeatmapView", () => {
  it("渲染统计条与主链泳道", () => {
    render(<ModuleHeatmapView />)
    expect(screen.getByTestId("module-heatmap-view")).toBeTruthy()
    expect(screen.getByTestId("heatmap-stats")).toBeTruthy()
    expect(screen.getByTestId("heatmap-lanes")).toBeTruthy()
    // 主链泳道至少覆盖孵化 / 起草 / 门控三段
    expect(screen.getByTestId("heatmap-lane-incubate")).toBeTruthy()
    expect(screen.getByTestId("heatmap-lane-draft")).toBeTruthy()
    expect(screen.getByTestId("heatmap-lane-gate")).toBeTruthy()
    // 门控泳道标出返工回路
    expect(screen.getByTestId("heatmap-rework-gate")).toBeTruthy()
  })

  it("芯片状态图例齐备：虚线=未接线、红点=调用出错", () => {
    render(<ModuleHeatmapView />)
    expect(screen.getByTestId("heatmap-legend-unwired").textContent).toContain("未接线")
    expect(screen.getByTestId("heatmap-legend-error").textContent).toContain("出错")
  })

  it("泳道被截断时显式告知隐藏数量（不静默丢模块）", () => {
    render(<ModuleHeatmapView />)
    // 主链泳道单条上限 MAIN_NODE_LIMIT=12，真实 atlas 下必有泳道超出；
    // 无此提示时用户会误以为模块就这么少。
    const hidden = document.querySelectorAll('[data-testid^="heatmap-hidden-"]')
    expect(hidden.length).toBeGreaterThan(0)
    expect(hidden[0].textContent).toMatch(/\d+/)
  })

  it("支撑泳道默认折叠，点击后展开", () => {
    render(<ModuleHeatmapView />)
    expect(screen.queryByTestId("heatmap-support-lanes")).toBeNull()
    fireEvent.click(screen.getByTestId("heatmap-toggle-support"))
    expect(screen.getByTestId("heatmap-support-lanes")).toBeTruthy()
    expect(screen.getByTestId("heatmap-lane-agent")).toBeTruthy()
  })

  it("未接线清单在全量接线后显示空态", () => {
    render(<ModuleHeatmapView />)
    const panel = screen.getByTestId("heatmap-unwired")
    expect(listUnwiredModules(MODULE_ATLAS)).toHaveLength(0)
    expect(panel.textContent).toContain("全部模块都在用")
    expect(panel.querySelector("ul")).toBeNull()
  })

  it("点击节点后下钻显示路径与接线信息", () => {
    render(<ModuleHeatmapView />)
    const target = MODULE_ATLAS.modules.find((m) => m.p === "src/lib/novel/control-plane/campaign-runner.ts")
    expect(target).toBeTruthy()
    fireEvent.click(screen.getByTestId(`heatmap-node-${moduleLabel("src/lib/novel/control-plane/campaign-runner.ts")}`))
    const drill = screen.getByTestId("heatmap-drill")
    expect(drill.textContent).toContain("src/lib/novel/control-plane/campaign-runner.ts")
  })

  it("埋点后会话日志出现记录且节点显示调用次数", () => {
    const store = useModuleHeatStore.getState()
    store.install()
    recordModuleHit({
      path: "src/lib/novel/control-plane/campaign-runner.ts",
      at: Date.now(),
      ok: true,
      ms: 12,
      detail: "巡航第1章 ready",
    })
    render(<ModuleHeatmapView />)
    const log = screen.getByTestId("heatmap-session-log")
    expect(log.textContent).toContain("campaign-runner")
    expect(log.textContent).toContain("巡航第1章 ready")
    expect(log.textContent).toContain("12ms")
    expect(screen.getByTestId("heatmap-node-campaign-runner").textContent).toContain("1")
    // 最近命中 → 泳道进入「当前路径」
    expect(screen.getByTestId("heatmap-lane-draft").getAttribute("data-active")).toBe("true")
  })

  it("泳道间流向边带上下游文案零命中时静止", () => {
    render(<ModuleHeatmapView />)
    const flow = screen.getByTestId("heatmap-flow-plan")
    expect(flow.getAttribute("data-flowing")).toBe("false")
    expect(flow.textContent).toContain("→")
    expect(screen.queryByTestId("heatmap-now")).toBeNull()
    expect(screen.getByTestId("heatmap-lightup")).toBeTruthy()
  })

  it("命中后下游流向边呼吸并出现当前进行一句话", async () => {
    const store = useModuleHeatStore.getState()
    store.install()
    recordModuleHit({
      path: "src/lib/novel/control-plane/campaign-runner.ts",
      at: Date.now(),
      ok: true,
    })
    render(<ModuleHeatmapView />)
    expect(screen.getByTestId("heatmap-flow-plan").getAttribute("data-flowing")).toBe("true")
    const now = screen.getByTestId("heatmap-now")
    expect(now.textContent?.length).toBeGreaterThan(0)
    expect(screen.queryByTestId("heatmap-lightup")).toBeNull()
  })

  it("空态点亮按钮一切到主控", async () => {
    const { useWikiStore } = await import("@/stores/wiki-store")
    const before = useWikiStore.getState().activeView
    render(<ModuleHeatmapView />)
    fireEvent.click(screen.getByTestId("heatmap-lightup"))
    expect(useWikiStore.getState().activeView).toBe("mainControl")
    useWikiStore.getState().setActiveView(before)
  })

  it("过滤框可按路径缩小模块集合", () => {
    render(<ModuleHeatmapView />)
    fireEvent.change(screen.getByTestId("heatmap-search"), { target: { value: "campaign-runner" } })
    expect(screen.getByTestId("heatmap-node-campaign-runner")).toBeTruthy()
    expect(screen.queryByTestId("heatmap-node-incubator")).toBeNull()
  })

  // TASK-006：快照此前只写不读（loadHeatSnapshot 零调用方）。视图挂载时必须回填。
  it("挂载时回填磁盘快照：冷启动不再空图", async () => {
    const { useWikiStore } = await import("@/stores/wiki-store")
    useWikiStore.setState({ project: { id: "p1", name: "proj", path: "/proj" } })
    mocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        fileVersion: 1,
        sessionStartedAt: 1,
        savedAt: 2,
        hits: [
          { path: "src/lib/novel/control-plane/campaign-runner.ts", at: Date.now(), ok: true, ms: 7 },
        ],
      }),
    )
    try {
      render(<ModuleHeatmapView />)
      await waitFor(() => {
        expect(screen.getByTestId("heatmap-node-campaign-runner").textContent).toContain("1")
      })
      expect(mocks.readFile).toHaveBeenCalledWith("/proj/.novel/telemetry/module-heat.json")
      expect(screen.getByTestId("heatmap-session-log").textContent).toContain("campaign-runner")
    } finally {
      useWikiStore.setState({ project: null })
    }
  })

  // B6：hydratedFor 是 per-project —— 切项目后视图必须重新回填，且不显示上一项目的命中。
  it("切项目后重新回填新项目快照，旧项目命中不残留", async () => {
    const { useWikiStore } = await import("@/stores/wiki-store")
    useWikiStore.setState({ project: { id: "p1", name: "projA", path: "/projA" } })
    mocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        fileVersion: 1,
        sessionStartedAt: 1,
        savedAt: 2,
        hits: [{ path: "src/lib/novel/control-plane/campaign-runner.ts", at: Date.now(), ok: true, ms: 3 }],
      }),
    )
    try {
      render(<ModuleHeatmapView />)
      await waitFor(() => {
        expect(mocks.readFile).toHaveBeenCalledWith("/projA/.novel/telemetry/module-heat.json")
      })
      await waitFor(() => {
        expect(screen.getByTestId("heatmap-session-log").textContent).toContain("campaign-runner")
      })

      mocks.readFile.mockResolvedValueOnce(
        JSON.stringify({
          fileVersion: 1,
          sessionStartedAt: 1,
          savedAt: 2,
          hits: [{ path: "src/lib/novel/control-plane/autonomous-incubator.ts", at: Date.now(), ok: true, ms: 4 }],
        }),
      )
      act(() => {
        useWikiStore.setState({ project: { id: "p2", name: "projB", path: "/projB" } })
      })
      await waitFor(() => {
        expect(mocks.readFile).toHaveBeenCalledWith("/projB/.novel/telemetry/module-heat.json")
      })
      await waitFor(() => {
        expect(screen.getByTestId("heatmap-session-log").textContent).toContain("incubator")
      })
      // A 项目的命中窗口不得残留在 B 项目里
      expect(screen.getByTestId("heatmap-session-log").textContent).not.toContain("campaign-runner")
    } finally {
      useWikiStore.setState({ project: null })
    }
  })

  // B8/B14：手动「立即落盘」与 app 轮询共用 store.flush —— 原子写、先回填、单飞。
  it("手动「立即落盘」走原子写并回显落盘时间", async () => {
    const { useWikiStore } = await import("@/stores/wiki-store")
    useWikiStore.setState({ project: { id: "p1", name: "proj", path: "/proj" } })
    try {
      const store = useModuleHeatStore.getState()
      store.install()
      recordModuleHit({ path: "src/lib/novel/control-plane/campaign-runner.ts", at: Date.now(), ok: true })
      render(<ModuleHeatmapView />)
      await waitFor(() => {
        expect(mocks.readFile).toHaveBeenCalledWith("/proj/.novel/telemetry/module-heat.json")
      })
      fireEvent.click(screen.getByTestId("heatmap-flush"))
      await waitFor(() => {
        expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
      })
      expect(mocks.writeFile).not.toHaveBeenCalled()
      await waitFor(() => {
        expect(screen.getByTestId("heatmap-flushed")).toBeTruthy()
      })
    } finally {
      useWikiStore.setState({ project: null })
    }
  })

  it("无项目路径时视图不读盘（不造假数据）", () => {
    render(<ModuleHeatmapView />)
    expect(mocks.readFile).not.toHaveBeenCalled()
  })
})

const SYNTHETIC_UNWIRED_ATLAS: ModuleAtlas = {
  schemaVersion: 1,
  generator: "spec-synthetic",
  stages: [
    { id: "draft", label: "正文起草" },
    { id: "analysis", label: "解析与工具" },
  ],
  stats: { modules: 3, reachable: 1, unwired: 2, orphan: 1, specOnly: 1 },
  modules: [
    { p: "src/synthetic/wired-entry.ts", s: 0, l: 40, r: true, o: false, x: false, i: [] },
    { p: "src/synthetic/spec-only-helper.ts", s: 1, l: 136, r: false, o: false, x: true, i: [] },
    { p: "src/synthetic/orphan-helper.ts", s: 1, l: 88, r: false, o: true, x: false, i: [] },
  ],
}

describe("ModuleHeatmapView 分支覆盖补齐", () => {
  const heatStore = () => useModuleHeatStore.getState()

  it("未知路径命中不崩：stageOf miss 与 activeLanes 跳过未知", () => {
    heatStore().install()
    recordModuleHit({ path: "src/unknown/fake-module.ts", at: Date.now(), ok: true })
    render(<ModuleHeatmapView />)
    expect(screen.getByTestId("module-heatmap-view")).toBeTruthy()
    // 未知路径仍进会话日志（label 回退 basename），但不点亮任何泳道
    expect(screen.getByTestId("heatmap-session-log").textContent).toContain("fake-module")
    expect(screen.getByTestId("heatmap-lane-draft").getAttribute("data-active")).toBe("false")
  })

  it("跨泳道命中：prev 链与分步计数同时覆盖", () => {
    heatStore().install()
    recordModuleHit({ path: "src/lib/novel/control-plane/campaign-runner.ts", at: Date.now() - 1000, ok: true })
    recordModuleHit({ path: "src/lib/novel/chapter/chapter-pipeline.ts", at: Date.now(), ok: true })
    render(<ModuleHeatmapView />)
    // 最新命中在 plan（draft 为上一步），两条泳道都进入当前路径
    expect(screen.getByTestId("heatmap-now")).toBeTruthy()
    expect(screen.getByTestId("heatmap-flow-plan").getAttribute("data-flowing")).toBe("true")
    expect(screen.getByTestId("heatmap-lane-plan").getAttribute("data-active")).toBe("true")
    expect(screen.getByTestId("heatmap-lane-draft").getAttribute("data-active")).toBe("true")
  })

  it("全部未知命中时不渲染 nowStep", () => {
    heatStore().install()
    recordModuleHit({ path: "src/unknown/a.ts", at: Date.now() - 1000, ok: true })
    recordModuleHit({ path: "src/unknown/b.ts", at: Date.now(), ok: true })
    render(<ModuleHeatmapView />)
    expect(screen.queryByTestId("heatmap-now")).toBeNull()
    const logText = screen.getByTestId("heatmap-session-log").textContent ?? ""
    expect(logText).toContain("✓")
    expect(logText).toMatch(/[ab]/)
  })

  it("60 秒前命中不计入当前路径", () => {
    heatStore().install()
    recordModuleHit({ path: "src/lib/novel/control-plane/campaign-runner.ts", at: Date.now() - 120_000, ok: true })
    render(<ModuleHeatmapView />)
    expect(screen.getByTestId("heatmap-lane-draft").getAttribute("data-active")).toBe("false")
    expect(screen.getByTestId("heatmap-flow-plan").getAttribute("data-flowing")).toBe("false")
    // 旧命中仍在日志里（只是不算当前路径）
    expect(screen.getByTestId("heatmap-session-log").textContent).toContain("campaign-runner")
  })

  it("出错命中显示错误红点与失败符号", () => {
    heatStore().install()
    recordModuleHit({ path: "src/lib/novel/control-plane/campaign-runner.ts", at: Date.now(), ok: false, ms: 5, detail: "boom" })
    render(<ModuleHeatmapView />)
    const log = screen.getByTestId("heatmap-session-log")
    expect(log.textContent).toContain("✗")
    expect(log.textContent).toContain("boom")
    const node = screen.getByTestId("heatmap-node-campaign-runner")
    expect(node.querySelector(".bg-destructive")).toBeTruthy()
  })

  it("支撑泳道命中走 nowStepSupport 分支", () => {
    heatStore().install()
    recordModuleHit({ path: "src/lib/agent/capability-trace-store.ts", at: Date.now(), ok: true })
    render(<ModuleHeatmapView />)
    expect(screen.getByTestId("heatmap-now")).toBeTruthy()
    fireEvent.click(screen.getByTestId("heatmap-toggle-support"))
    expect(screen.getByTestId("heatmap-lane-agent").getAttribute("data-active")).toBe("true")
  })

  it("无项目时点立即落盘不写盘", async () => {
    const { useWikiStore } = await import("@/stores/wiki-store")
    useWikiStore.setState({ project: null })
    render(<ModuleHeatmapView />)
    fireEvent.click(screen.getByTestId("heatmap-flush"))
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(screen.queryByTestId("heatmap-flushed")).toBeNull()
  })

  it("下钻无入边模块（synthetic atlas）：零引用回退/未接线标记/混合日志符号", () => {
    mockAtlas.value = SYNTHETIC_UNWIRED_ATLAS
    heatStore().install()
    const target = "src/synthetic/spec-only-helper.ts"
    recordModuleHit({ path: target, at: Date.now() - 1000, ok: true, ms: 3 })
    recordModuleHit({ path: target, at: Date.now(), ok: false, detail: "err-detail" })
    render(<ModuleHeatmapView />)
    // analysis 在支撑泳道（默认折叠），先展开再下钻
    fireEvent.click(screen.getByTestId("heatmap-toggle-support"))
    fireEvent.click(screen.getByTestId(`heatmap-node-${moduleLabel(target)}`))
    const drill = screen.getByTestId("heatmap-drill")
    expect(drill.textContent).toContain(target)
    expect(drill.textContent).toContain("被 0 个模块引用")
    expect(drill.textContent).toContain("err-detail")
    expect(drill.textContent).toContain("没人用（只有测试引用或零引用）")
    expect(screen.getByTestId(`heatmap-node-${moduleLabel(target)}`).getAttribute("data-unwired")).toBe("true")
    const drillLog = screen.getByTestId("heatmap-drill-log")
    expect(drillLog.textContent).toContain("✓")
    expect(drillLog.textContent).toContain("✗")
    expect(drillLog.textContent).toContain("err-detail")
  })
})

describe("ModuleHeatmapView 覆盖补齐：未接线清单下钻", () => {
  it("点未接线清单项（synthetic atlas）→ 下钻到该模块（与点节点同一路径）", () => {
    mockAtlas.value = SYNTHETIC_UNWIRED_ATLAS
    render(<ModuleHeatmapView />)
    const expected = listUnwiredModules(SYNTHETIC_UNWIRED_ATLAS)
    const panel = screen.getByTestId("heatmap-unwired")
    const buttons = within(panel).getAllByRole("button")
    expect(buttons).toHaveLength(2)

    // 依次验证 specOnly（x=true, o=false）与 orphan（x=false, o=true），覆盖 x || o 双侧分支
    for (const [idx, reasonText] of [
      [0, "只有测试在用"],
      [1, "零引用"],
    ] as const) {
      fireEvent.click(buttons[idx])
      expect(buttons[idx].textContent).toContain(moduleLabel(expected[idx].path))
      expect(buttons[idx].textContent).toContain(reasonText)
      const drill = screen.getByTestId("heatmap-drill").textContent ?? ""
      expect(drill).toContain(expected[idx].path)
      expect(drill).toContain("被 0 个模块引用")
      expect(drill).toContain("没人用（只有测试引用或零引用）")
    }
  })

  it("synthetic atlas 全量接线（0/0）→ 未接线清单显示「全部模块都在用」", () => {
    mockAtlas.value = {
      ...SYNTHETIC_UNWIRED_ATLAS,
      stats: { modules: 1, reachable: 1, unwired: 0, orphan: 0, specOnly: 0 },
      modules: [SYNTHETIC_UNWIRED_ATLAS.modules[0]],
    }
    render(<ModuleHeatmapView />)
    const panel = screen.getByTestId("heatmap-unwired")
    expect(panel.textContent).toContain("全部模块都在用")
    expect(panel.querySelector("ul")).toBeNull()
  })
})

describe("ModuleHeatmapView G2/G4 交互与联动", () => {
  const heatStore = () => useModuleHeatStore.getState()

  it("状态筛选条：全部 / 活跃 / 出错 / 冷门过滤泳道与节点", () => {
    heatStore().install()
    const now = Date.now()
    recordModuleHit({ path: "src/lib/novel/control-plane/campaign-runner.ts", at: now - 10, ok: true, ms: 42 })
    recordModuleHit({ path: "src/lib/novel/chapter/chapter-pipeline.ts", at: now, ok: false, ms: 15 })
    render(<ModuleHeatmapView />)

    fireEvent.click(screen.getByTestId("heatmap-filter-error"))
    expect(screen.queryByTestId("heatmap-node-chapter-pipeline")).toBeTruthy()
    expect(screen.queryByTestId("heatmap-node-campaign-runner")).toBeNull()

    fireEvent.click(screen.getByTestId("heatmap-filter-active"))
    expect(screen.queryByTestId("heatmap-node-campaign-runner")).toBeTruthy()
    expect(screen.queryByTestId("heatmap-node-chapter-pipeline")).toBeTruthy()
    expect(screen.queryByTestId("heatmap-lane-bootstrap")).toBeNull()

    fireEvent.click(screen.getByTestId("heatmap-filter-cold"))
    expect(screen.queryByTestId("heatmap-node-campaign-runner")).toBeNull()
    expect(screen.queryByTestId("heatmap-lane-bootstrap")).toBeTruthy()

    fireEvent.click(screen.getByTestId("heatmap-filter-all"))
    expect(screen.queryByTestId("heatmap-node-campaign-runner")).toBeTruthy()
    expect(screen.queryByTestId("heatmap-lane-bootstrap")).toBeTruthy()
  })

  it("单泳道展开与收起切换（heatmap-hidden-* ↔ heatmap-collapse-*）", () => {
    render(<ModuleHeatmapView />)
    const expandBtn = screen.getByTestId("heatmap-hidden-draft")
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false")

    fireEvent.click(expandBtn)
    const collapseBtn = screen.getByTestId("heatmap-collapse-draft")
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("true")

    fireEvent.click(collapseBtn)
    expect(screen.getByTestId("heatmap-hidden-draft")).toBeTruthy()
  })

  it("!entry.r 不可达节点点击下钻显示 unwiredReasonUnreachable，hot 样式使用 oklch color-mix", () => {
    mockAtlas.value = {
      schemaVersion: 1,
      generator: "spec-unreachable",
      stages: [{ id: "draft", label: "正文起草" }],
      stats: { modules: 1, reachable: 0, unwired: 1, orphan: 0, specOnly: 0 },
      modules: [
        { p: "src/synthetic/unreachable-entry.ts", s: 0, l: 25, r: false, o: false, x: false, i: [] },
      ],
    }
    useModuleHeatStore.getState().setFocusStage("draft")
    render(<ModuleHeatmapView />)
    fireEvent.click(within(screen.getByTestId("heatmap-unwired")).getAllByRole("button")[0])
    expect(useModuleHeatStore.getState().focusStage).toBeNull()
    expect(screen.getByTestId("heatmap-drill-unwired-reason").textContent).toContain("进不去")

    expect(heatBackgroundStyle(0, false)).toBeUndefined()
    expect(heatBackgroundStyle(0.75, true)?.backgroundColor).toContain("color-mix(in oklch, var(--accent)")
  })

  it("无项目路径时落盘按钮禁用", async () => {
    const { useWikiStore } = await import("@/stores/wiki-store")
    useWikiStore.setState({ project: null })
    render(<ModuleHeatmapView />)
    const flushBtn = screen.getByTestId("heatmap-flush") as HTMLButtonElement
    expect(flushBtn.disabled).toBe(true)
  })

  it("泳道跳转按钮写入 focusStage 并切换到 pipelineMotion，DevToolsHeader 标签可切换视图并清除 focusStage", async () => {
    const { useWikiStore } = await import("@/stores/wiki-store")
    const beforeView = useWikiStore.getState().activeView
    useWikiStore.setState({ activeView: "moduleHeatmap" })
    try {
      render(<ModuleHeatmapView />)
      expect(screen.getByTestId("devtools-header")).toBeTruthy()

      fireEvent.click(screen.getByTestId("heatmap-lane-jump-draft"))
      expect(useModuleHeatStore.getState().focusStage).toBe("draft")
      expect(useWikiStore.getState().activeView).toBe("pipelineMotion")

      useWikiStore.setState({ activeView: "moduleHeatmap" })
      fireEvent.click(screen.getByTestId("devtools-tab-pipeline"))
      expect(useWikiStore.getState().activeView).toBe("pipelineMotion")
      expect(useModuleHeatStore.getState().focusStage).toBeNull()
    } finally {
      useModuleHeatStore.getState().setFocusStage(null)
      useWikiStore.setState({ activeView: beforeView })
    }
  })

  it("ModuleHeatmapDrill 直接覆盖跳转回退、溢出引用按钮点击、外链依赖、错误日志与 specOnly/orphan 理由", () => {
    const onSelect = vi.fn()
    const onJumpToPipeline = vi.fn()
    const manyPaths = Array.from({ length: 10 }, (_, idx) => `src/lib/mod-${idx}.ts`)
    const atlasModules = manyPaths.map((p) => ({
      p,
      s: 0,
      l: 12,
      r: true,
      o: false,
      x: false,
      i: [] as number[],
    }))
    const entrySpecOnly = {
      p: "src/lib/custom/entry.ts",
      s: 99, // 故意越界，验证 stageId 回退 "other" 与 STAGE_TO_PIPELINE_STAGE 回退 "goal"
      l: 88,
      r: true,
      o: false,
      x: true,
      i: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      e: ["lucide-react", "zod"],
    }
    const { rerender } = render(
      <ModuleHeatmapDrill
        entry={entrySpecOnly}
        heat={{ count: 5, errors: 2, lastAt: 1_700_000_000_000, totalMs: 250 }}
        stages={[{ id: "draft", label: "正文起草" }]}
        selectedLog={[
          { at: 1_700_000_000_000, path: entrySpecOnly.p, label: "entry", ok: true, ms: 42, detail: "done" },
          { at: 1_700_000_001_000, path: entrySpecOnly.p, label: "entry", ok: false },
        ]}
        inboundPaths={manyPaths}
        atlasModules={atlasModules}
        onSelect={onSelect}
        onJumpToPipeline={onJumpToPipeline}
      />,
    )

    fireEvent.click(screen.getByTestId("heatmap-drill-jump"))
    expect(onJumpToPipeline).toHaveBeenCalledWith("goal", "other")
    expect(screen.getByTestId("heatmap-drill-unwired-reason").textContent).toBeTruthy()
    expect(screen.getByTestId("heatmap-drill-latency").textContent).toBeTruthy()
    expect(screen.getByTestId("heatmap-drill-log").textContent).toContain("42ms")
    expect(screen.getByTestId("heatmap-drill-log").textContent).toContain("✗")
    expect(screen.getByText("lucide-react")).toBeTruthy()
    expect(screen.getAllByText("+2").length).toBeGreaterThanOrEqual(2)

    fireEvent.click(screen.getAllByTitle("src/lib/mod-0.ts")[0])
    expect(onSelect).toHaveBeenCalledWith("src/lib/mod-0.ts")

    // orphan (o: true, x: false) 理由分支
    rerender(
      <ModuleHeatmapDrill
        entry={{ ...entrySpecOnly, x: false, o: true, e: [] }}
        stages={[{ id: "draft", label: "正文起草" }]}
        selectedLog={[]}
        inboundPaths={[]}
        atlasModules={atlasModules}
        onSelect={onSelect}
      />,
    )
    expect(screen.getByTestId("heatmap-drill-unwired-reason").textContent).toBeTruthy()
  })
})
