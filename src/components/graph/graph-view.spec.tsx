// @vitest-environment jsdom
import React from "react"
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, configure } from "@testing-library/react"
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import { GraphView } from "./graph-view"
import { GraphInsightsPanel } from "./graph-insights-panel"
import Graph from "graphology"
import { HighlightManager } from "./sigma-graph-views"
import { MindMapGraphView } from "./mindmap-views"
import type { GraphNode, GraphEdge, CommunityInfo } from "@/lib/wiki-graph"
import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"
import zhLocale from "@/i18n/zh.json"

function lookupZhLocale(key: string): string | undefined {
  let o: unknown = zhLocale
  for (const p of key.split(".")) {
    if (o == null || typeof o !== "object") return undefined
    o = (o as Record<string, unknown>)[p]
  }
  return typeof o === "string" ? o : undefined
}

// 覆盖率负载下 sigma 渲染较慢：放宽 waitFor 默认超时，避免时序偶发
configure({ asyncUtilTimeout: 30000 })
// T5 flaky 治理（2026-08-23）：全量并发下 fork worker 启动/渲染易击穿默认 5s
// testTimeout（实测 source-sidebar 类场景 5486ms 超时）。R7（2026-09-08）提至 30s
// 消除全量并发下剩余 10s 击穿（隔离 74/74 绿已证无产品缺陷）。
vi.setConfig({ testTimeout: 30_000 })

interface WikiStateLike {
  project: { id: string; name: string; path: string } | null
  theme?: string
  novelMode: boolean
  dataVersion: number
  graphColorMode: string
  graphDisplayMode: string
  graphMode: string
  graphLabelDisplayMode: string
  graphEdgeColorHex: string
  graphEdgeStrengthPercent: number
  graphEdgeStyle: string
  graphEdgeLabelsAlwaysVisible: boolean
  graphShowFilters: boolean
  selectedFile: string | null
  embeddingConfig: { enabled: boolean; model: string }
  setSelectedFile: (path: string | null) => void
  setFileContent: (content: string) => void
  setPendingEditorHighlight: (highlight: { path: string; text: string; nonce: number } | null) => void
  setActiveView: (view: string) => void
  bumpDataVersion: () => void
  setGraphStats: (stats: unknown) => void
  setRefreshGraph: (fn: (() => void) | null) => void
}

const mocks = vi.hoisted(() => {
  const state: WikiStateLike = {
    project: null,
    novelMode: true,
    dataVersion: 0,
    graphColorMode: "type",
    graphDisplayMode: "graph",
    graphMode: "overview",
    graphLabelDisplayMode: "all",
    graphEdgeColorHex: "#7f8ea3",
    graphEdgeStrengthPercent: 180,
    graphEdgeStyle: "curve",
    graphEdgeLabelsAlwaysVisible: false,
    graphShowFilters: false,
    selectedFile: null,
    embeddingConfig: { enabled: false, model: "" },
    setSelectedFile: vi.fn((path: string | null) => {
      state.selectedFile = path
    }),
    setFileContent: vi.fn(),
    setPendingEditorHighlight: vi.fn(),
    setActiveView: vi.fn(),
    bumpDataVersion: vi.fn(() => {
      state.dataVersion += 1
    }),
    setGraphStats: vi.fn(),
    setRefreshGraph: vi.fn(),
  }
  return {
    state,
    readFile: vi.fn(),
    writeFileAtomic: vi.fn(),
    createDirectory: vi.fn(),
    fileExists: vi.fn(),
    pickOpen: vi.fn(),
    pickSave: vi.fn(),
    buildWikiGraph: vi.fn(),
    loadForeshadowingTracker: vi.fn(),
    embedPage: vi.fn(),
    findSurprisingConnections: vi.fn(),
    detectKnowledgeGaps: vi.fn(),
    buildEditableGraphNodePage: vi.fn(),
    openMocks: {
      openProject: vi.fn(),
      claimProjectOwnership: vi.fn(),
      hydrateProjectOnOpen: vi.fn(),
      toastError: vi.fn(),
      toastSuccess: vi.fn(),
      toastInfo: vi.fn(),
    },
    t: vi.fn((key: string, params?: Record<string, unknown>) => {
      const raw = lookupZhLocale(key) ?? key
      if (!params) return raw
      return raw.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => (params[k] !== undefined ? String(params[k]) : `{{${k}}}`))
    }),
    fa2: { inferSettings: vi.fn(() => ({})), assign: vi.fn() },
  }
})

// ── Module mocks ────────────────────────────────────────────────────

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: Object.assign(
        (selector: (s: WikiStateLike) => unknown) => selector(mocks.state),
        { getState: () => mocks.state },
      ),
    
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
  // i18next v26 use() 校验 module.type 必须存在，否则抛 "wrong module"（spec 环境修复）
  initReactI18next: { type: "3rdParty", init: () => {} },
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: mocks.readFile,
      writeFileAtomic: mocks.writeFileAtomic,
      createDirectory: mocks.createDirectory,
      fileExists: mocks.fileExists,
      pickOpen: mocks.pickOpen,
      pickSave: mocks.pickSave,
      openProject: mocks.openMocks.openProject,
    
  }
})

vi.mock("@/lib/wiki-graph", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki-graph")>()
  return {
    ...actual,
      buildWikiGraph: mocks.buildWikiGraph,
    
  }
})

vi.mock("@/lib/graph-insights", () => ({
  findSurprisingConnections: mocks.findSurprisingConnections,
  detectKnowledgeGaps: mocks.detectKnowledgeGaps,
}))

vi.mock("@/lib/graph-node-page", () => ({
  buildEditableGraphNodePage: mocks.buildEditableGraphNodePage,
}))

vi.mock("@/lib/novel/planning/foreshadowing-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning/foreshadowing-tracker")>()
  return {
    ...actual,
      loadForeshadowingTracker: mocks.loadForeshadowingTracker,
    
  }
})

vi.mock("@/lib/embedding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding")>()
  return {
    ...actual,
      embedPage: mocks.embedPage,
    
  }
})

vi.mock("@/lib/project-owner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-owner")>()
  return {
    ...actual,
      claimProjectOwnership: mocks.openMocks.claimProjectOwnership,
    
  }
})

vi.mock("@/lib/composition-root", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/composition-root")>()
  return {
    ...actual,
      hydrateProjectOnOpen: mocks.openMocks.hydrateProjectOnOpen,
    
  }
})

// W5 覆盖补齐：dashboard 隐藏键读取抛错分支（graph-view.tsx L189 降级空集）。
// 默认直通真实实现，仅 flag 开启时抛错；既有 T2 用例行为不受影响。
const dashFlags = vi.hoisted(() => ({ throwOnLoad: false }))

vi.mock("@/components/novel/dashboard-filter-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/novel/dashboard-filter-storage")>()
  return {
    ...actual,
    loadDashboardHiddenTypes: (): Set<string> => {
      if (dashFlags.throwOnLoad) throw new Error("storage denied")
      return actual.loadDashboardHiddenTypes()
    },
  }
})

vi.mock("@/lib/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/toast")>()
  return {
    ...actual,
      toast: {
        error: mocks.openMocks.toastError,
        success: mocks.openMocks.toastSuccess,
        info: mocks.openMocks.toastInfo,
      },
    
  }
})

vi.mock("graphology-layout-forceatlas2", () => ({
  default: mocks.fa2,
}))

vi.mock("sigma/rendering", () => ({
  EdgeArrowProgram: class {},
  EdgeClampedProgram: class {},
  EdgeLineProgram: class {},
}))

vi.mock("@sigma/edge-curve", () => ({
  default: class {},
}))

const sigma = vi.hoisted(() => {
  const events: Record<string, (...args: unknown[]) => void> = {}
  const camera = { animatedZoom: vi.fn(), animatedUnzoom: vi.fn(), animatedReset: vi.fn(), animate: vi.fn() }
  const container = { style: {} as Record<string, string> }
  let graph: unknown = null
  let settings: unknown = null
  return {
    events,
    camera,
    container,
    getGraph: () => graph,
    setGraph: (g: unknown) => {
      graph = g
    },
    setSettings: (s: unknown) => {
      settings = s
    },
    getSettings: () => settings,
    registerEvents: vi.fn((handlers: Record<string, (...a: unknown[]) => void>) => {
      for (const [key, handler] of Object.entries(handlers)) events[key] = handler
    }),
    viewportToGraph: (p: unknown) => p,
    refresh: vi.fn(),
    setSetting: vi.fn(),
    getContainer: () => container,
    getCamera: () => camera,
  }
})

vi.mock("@react-sigma/core", async () => {
  const React = await import("react")
  return {
    SigmaContainer: ({ children, settings }: { children: React.ReactNode; settings: unknown }) => {
      sigma.setSettings(settings)
      return React.createElement("div", { "data-testid": "sigma-container" }, children)
    },
    useLoadGraph: () => (graph: unknown) => sigma.setGraph(graph),
    useSetSettings: () => sigma.setSetting,
    useRegisterEvents: () => (handlers: Record<string, (...a: unknown[]) => void>) =>
      sigma.registerEvents(handlers),
    useSigma: () => sigma,
  }
})

// ── Fixtures ────────────────────────────────────────────────────────

const PROJECT = { id: "p1", name: "Test", path: "/p/test" }

function makeNode(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: "n1",
    label: "Alpha",
    type: "character",
    path: "/p/test/wiki/chapters/alpha.md",
    linkCount: 2,
    community: 0,
    ...overrides,
  }
}

function makeEdge(overrides: Partial<GraphEdge> = {}): GraphEdge {
  return {
    source: "n1",
    target: "n2",
    weight: 5,
    relation: "APPEARS_IN",
    ...overrides,
  }
}

const BASIC_NODES: GraphNode[] = [
  makeNode({ id: "n1", label: "Alpha", type: "character", path: "/p/test/wiki/chapters/alpha.md", linkCount: 3, community: 0 }),
  makeNode({ id: "n2", label: "", type: "event", path: "/p/test/wiki/events/battle.md", linkCount: 1, community: 1 }),
  makeNode({ id: "x:y:z", label: "   ", type: "foreshadowing", path: "/p/test/wiki/events/fs.md", linkCount: 2, community: 1 }),
  makeNode({ id: "unknown-type-node", label: "custom", type: "custom-type", path: "/p/test/wiki/other.md", linkCount: 0, community: 2 }),
]

const BASIC_EDGES: GraphEdge[] = [
  makeEdge({ source: "n1", target: "n2", weight: 5, relation: "APPEARS_IN" }),
  // reverse duplicate → skipped by GraphLoader
  makeEdge({ source: "n2", target: "n1", weight: 5, relation: "APPEARS_IN" }),
  // target not in graph → skipped by GraphLoader
  makeEdge({ source: "n1", target: "ghost", weight: 1, relation: "UNKNOWN_REL" }),
  // unknown relation label
  makeEdge({ source: "x:y:z", target: "n2", weight: 2, relation: "CUSTOM_REL" }),
]

const BASIC_RESULT = {
  nodes: BASIC_NODES,
  edges: BASIC_EDGES,
  communities: [{ id: 0, nodeCount: 2, topNodes: ["Alpha"], cohesion: 0.9 } as CommunityInfo],
}

// overview 预设 allowedNodeTypes 只放行：character/chapter/event/location/item/organization/
// foreshadowing/secret/conflict；minimumEdgeWeight=2 过滤低权重边。
const DOC_NODES: GraphNode[] = [
  makeNode({ id: "ev:war", label: "大战", type: "event", path: "/p/test/wiki/events/war.md", linkCount: 2, community: 0 }),
  makeNode({ id: "fo:a", label: "伏笔A", type: "foreshadowing", path: "/p/test/wiki/events/foa.md", linkCount: 1, community: 0 }),
  makeNode({ id: "sc:1", label: "秘密A", type: "secret", path: "/p/test/wiki/secrets/sc1.md", linkCount: 1, community: 0 }),
  makeNode({ id: "cf:1", label: "冲突A", type: "conflict", path: "/p/test/wiki/conflicts/cf1.md", linkCount: 1, community: 0 }),
  makeNode({ id: "ch:1", label: "第一章", type: "chapter", linkCount: 1, community: 0 }),
  makeNode({ id: "ch:lin", label: "林烬", type: "character", path: "/p/test/wiki/chapters/lin.md", linkCount: 4, community: 0 }),
  makeNode({ id: "loc:town", label: "小镇", type: "location", path: "/p/test/wiki/locations/town.md", linkCount: 1, community: 0 }),
]

const DOC_EDGES: GraphEdge[] = [
  makeEdge({ source: "ch:lin", target: "ev:war", weight: 5, relation: "APPEARS_IN" }),
  makeEdge({ source: "ev:war", target: "fo:a", weight: 3, relation: "FORESHADOWS" }),
  makeEdge({ source: "ch:lin", target: "ch:1", weight: 2, relation: "APPEARS_IN" }),
  makeEdge({ source: "ch:lin", target: "sc:1", weight: 2, relation: "KNOWS" }),
  // weight 1 < minimumEdgeWeight(2) → 被过滤 → cf:1 在文档视图中孤立
  makeEdge({ source: "ch:lin", target: "cf:1", weight: 1, relation: "KNOWS" }),
  makeEdge({ source: "ch:lin", target: "loc:town", weight: 2, relation: "LOCATED_IN" }),
]

function setState(patch: Record<string, unknown>): void {
  Object.assign(mocks.state, patch)
}

async function renderLoadedGraph(patch: Record<string, unknown> = {}) {
  mocks.buildWikiGraph.mockResolvedValue(BASIC_RESULT)
  mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
  setState({ project: PROJECT, ...patch })
  const utils = render(<GraphView />)
  await waitFor(() => {
    expect(screen.getByTestId("sigma-container")).toBeTruthy()
  })
  // R7 flaky 勘误（2026-09-24）：容器出现≠数据入图。右键菜单 handler 闭包依赖
  // 已提交的 nodes/edges，fireSigmaEvent 前必须等真数据落定，否则菜单类用例在
  // 全量 CPU 饥饿下确定性超时（与 renderFixture 内部门同因）。此处统一设门，
  // 调用方不再需要各自 waitForGraph。
  await waitForGraph()
  return utils
}

async function renderDocumentView(patch: Record<string, unknown> = {}) {
  mocks.buildWikiGraph.mockResolvedValue({ nodes: DOC_NODES, edges: DOC_EDGES, communities: [] })
  mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
  mocks.findSurprisingConnections.mockReturnValue([])
  mocks.detectKnowledgeGaps.mockReturnValue([])
  setState({ project: PROJECT, graphDisplayMode: "document", ...patch })
  const utils = render(<GraphView />)
  await waitFor(() => {
    expect(screen.getByText("小说图谱文档")).toBeTruthy()
  })
  return utils
}

function fireSigmaEvent(name: string, payload: unknown): void {
  act(() => {
    sigma.events[name]?.(payload)
  })
}

/** graph 由异步数据加载后 loadGraph 写入——waitFor 容器出现不能保证已入图，统一等待 graph 就绪 */
async function waitForGraph(): Promise<ReturnType<typeof sigma.getGraph>> {
  await waitFor(() => {
    expect(sigma.getGraph()).not.toBeNull()
  })
  return sigma.getGraph()
}

function resetBaseline(): void {
  mocks.buildWikiGraph.mockReset()
  mocks.readFile.mockReset()
  mocks.writeFileAtomic.mockReset()
  mocks.createDirectory.mockReset()
  mocks.fileExists.mockReset()
  mocks.pickOpen.mockReset()
  mocks.pickSave.mockReset()
  mocks.loadForeshadowingTracker.mockReset()
  mocks.embedPage.mockReset()
  mocks.fa2.assign.mockClear()
  mocks.fa2.inferSettings.mockClear()
  mocks.findSurprisingConnections.mockReset()
  mocks.detectKnowledgeGaps.mockReset()
  mocks.buildEditableGraphNodePage.mockReset()
  sigma.refresh.mockClear()
  sigma.setSetting.mockClear()
  // sigma 共享状态全量清理（防止跨测试泄漏）
  for (const key of Object.keys(sigma.events)) {
    delete sigma.events[key]
  }
  sigma.setGraph(null)
  sigma.setSettings(null)
  sigma.registerEvents.mockClear()
  sigma.camera.animatedZoom.mockClear()
  sigma.camera.animatedUnzoom.mockClear()
  sigma.camera.animatedReset.mockClear()
  sigma.camera.animate.mockClear()
  sigma.container.style.cursor = ""
  mocks.state.project = null
  mocks.state.dataVersion = 0
  mocks.state.novelMode = true
  mocks.state.graphColorMode = "type"
  mocks.state.graphDisplayMode = "graph"
  mocks.state.graphMode = "overview"
  mocks.state.graphLabelDisplayMode = "all"
  mocks.state.graphEdgeColorHex = "#7f8ea3"
  mocks.state.graphEdgeStrengthPercent = 180
  mocks.state.graphEdgeStyle = "curve"
  mocks.state.graphEdgeLabelsAlwaysVisible = false
  mocks.state.graphShowFilters = false
  mocks.state.selectedFile = null
  mocks.state.embeddingConfig = { enabled: false, model: "" }
  mocks.buildEditableGraphNodePage.mockReturnValue({
    path: "/p/test/wiki/characters/Alpha.md",
    pageId: "alpha",
    title: "Alpha",
    content: "# Alpha\n\n正文",
  })
}

// RTL 自动清理依赖 vitest globals（本仓库未开启），显式注册
afterEach(() => {
  cleanup()
  localStorage.clear()
  delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
})

describe("GraphView — 空态 / 加载 / 错误", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("无项目时渲染 graph.openProject 提示", () => {
    setState({ project: null })
    render(<GraphView />)
    expect(screen.getByText("打开项目以查看关系图")).toBeTruthy()
    expect(mocks.buildWikiGraph).not.toHaveBeenCalled()
  })

  it("加载中显示 graph.buildingGraph", async () => {
    let resolveLoad!: (value: unknown) => void
    mocks.buildWikiGraph.mockReturnValue(
      new Promise((resolve) => {
        resolveLoad = resolve
      }),
    )
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT })
    const { unmount } = render(<GraphView />)
    const skeleton = screen.getByTestId("graph-loading-skeleton")
    expect(skeleton).toBeTruthy()
    expect(skeleton).toHaveAttribute("aria-busy", "true")
    expect(screen.getByText("正在构建关系图...")).toBeTruthy()
    await act(async () => {
      resolveLoad(BASIC_RESULT)
    })
    await waitFor(() => expect(screen.queryByTestId("graph-loading-skeleton")).toBeNull())
    unmount()
  })

  it("文档视图筛选控件具备可访问名（aria-label）", async () => {
    const { unmount } = await renderDocumentView()
    expect(screen.getByLabelText("节点类型")).toBeTruthy()
    expect(screen.getByLabelText("状态")).toBeTruthy()
    expect(screen.getByLabelText("排序方式")).toBeTruthy()
    unmount()
  })

  it("构建失败显示错误信息并可重试（Error 实例）", async () => {
    mocks.buildWikiGraph.mockRejectedValue(new Error("boom"))
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("构建图谱失败：boom")).toBeTruthy()
    })
    expect(screen.getByText("重试")).toBeTruthy()
    mocks.buildWikiGraph.mockResolvedValue(BASIC_RESULT)
    fireEvent.click(screen.getByText("重试"))
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    unmount()
  })

  it("构建失败显示 i18n 兜底文案（非 Error 抛出）", async () => {
    mocks.buildWikiGraph.mockRejectedValue("plain-string")
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("构建图谱失败：plain-string")).toBeTruthy()
    })
    unmount()
  })

  it("空图谱显示 noPages + 小说模式提示", async () => {
    mocks.buildWikiGraph.mockResolvedValue({ nodes: [], edges: [], communities: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT, novelMode: true })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("暂无页面")).toBeTruthy()
    })
    expect(screen.getByText("导入大纲以开始构建小说图谱")).toBeTruthy()
    unmount()
  })

  it("空图谱显示非小说模式提示", async () => {
    mocks.buildWikiGraph.mockResolvedValue({ nodes: [], edges: [], communities: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT, novelMode: false })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("暂无页面")).toBeTruthy()
    })
    expect(screen.getByText("导入资料以开始构建知识图谱")).toBeTruthy()
    unmount()
  })
})

describe("GraphView — 图谱加载与 Sigma 生命周期", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("加载图谱后渲染 Sigma 容器、注册刷新函数并写入统计", async () => {
    await renderLoadedGraph()
    expect(screen.getByTestId("sigma-container")).toBeTruthy()
    const graph = await waitForGraph()
    expect(graph).not.toBeNull()
    // overview 预设 allowedNodeTypes 过滤掉 custom-type 节点 → 3 节点入图；
    // 4 条边中 1 条重复反向、1 条悬空被跳过 → 2 条边；
    // P0-2：统计口径与渲染一致，filteredEdgeCount == sigma 实际边数（2，非 3）。
    expect((graph as { nodes: () => string[] }).nodes()).toHaveLength(3)
    expect((graph as { edges: () => string[] }).edges()).toHaveLength(2)
    expect(mocks.state.setRefreshGraph).toHaveBeenCalled()
    await waitFor(() => {
      expect(mocks.state.setGraphStats).toHaveBeenCalledWith({
        nodeCount: 4,
        edgeCount: 4,
        hiddenCount: 1,
        filteredNodeCount: 3,
        filteredEdgeCount: 2,
      })
    })
  })

  it("dataVersion 变化触发重新加载", async () => {
    const { rerender } = await renderLoadedGraph()
    expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(1)
    setState({ dataVersion: 5 })
    await act(async () => {
      rerender(<GraphView />)
    })
    await waitFor(() => {
      expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(2)
    })
  })

  it("视觉旋钮未变时重渲染保持 settings 同一身份（#37 防 kill+重建风暴回归）", async () => {
    const { rerender } = await renderLoadedGraph()
    const before = sigma.getSettings()
    expect(before).toBeTruthy()
    await act(async () => {
      rerender(<GraphView />)
    })
    expect(sigma.getSettings()).toBe(before)
  })

  it("Sigma settings 默认启用 allowInvalidContainer 以容忍切视图首帧零宽", async () => {
    await renderLoadedGraph()
    expect(
      (sigma.getSettings() as { allowInvalidContainer?: boolean }).allowInvalidContainer,
    ).toBe(true)
  })

  it("视觉旋钮变化时 settings 更新（防过度 memo 冻结）", async () => {
    const { rerender } = await renderLoadedGraph()
    const before = sigma.getSettings()
    setState({ graphEdgeColorHex: "#123456" })
    await act(async () => {
      rerender(<GraphView />)
    })
    expect(sigma.getSettings()).not.toBe(before)
    expect((sigma.getSettings() as { defaultEdgeColor: string }).defaultEdgeColor).toBe("#123456")
  })

  describe("HighlightManager P0-1 三重加固（#37 stale refresh 回归）", () => {
    it("空图时跳过 refresh（空图守卫）", () => {
      sigma.setGraph(new Graph())
      sigma.refresh.mockClear()
      render(<HighlightManager highlightedNodes={new Set(["ghost"])} />)
      expect(sigma.refresh).not.toHaveBeenCalled()
    })

    it("非空图时高亮正常落定并刷新一次（守卫不误伤）", () => {
      const g = new Graph()
      g.addNode("a", { x: 0, y: 0, size: 1, color: "#000000", label: "A" })
      g.addNode("b", { x: 1, y: 1, size: 1, color: "#000000", label: "B" })
      sigma.setGraph(g)
      sigma.refresh.mockClear()
      render(<HighlightManager highlightedNodes={new Set(["a"])} />)
      expect(sigma.refresh).toHaveBeenCalledTimes(1)
      expect(g.getNodeAttribute("a", "insightHighlight")).toBe(true)
      expect(g.getNodeAttribute("b", "dimmed")).toBe(true)
    })
  })

  it("通过 store 注册的刷新函数触发重新加载，卸载时置空", async () => {
    const { unmount } = await renderLoadedGraph()
    const refresh = mocks.state.setRefreshGraph as unknown as ReturnType<typeof vi.fn>
    const thunk = refresh.mock.calls[refresh.mock.calls.length - 1]?.[0] as () => () => Promise<void>
    expect(typeof thunk).toBe("function")
    await act(async () => {
      const loadFn = thunk()
      await loadFn()
    })
    expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(2)
    unmount()
    expect(refresh).toHaveBeenLastCalledWith(null)
  })

  it("展示偏好写入 localStorage", async () => {
    await renderLoadedGraph({
      graphLabelDisplayMode: "focused",
      graphEdgeColorHex: "#123456",
      graphEdgeStrengthPercent: 200,
      graphEdgeStyle: "arrow",
    })
    expect(localStorage.getItem("lk-graph-label-display-mode")).toBe("focused")
    expect(localStorage.getItem("lk-graph-edge-color")).toBe("#123456")
    expect(localStorage.getItem("lk-graph-edge-strength-v2")).toBe("200")
    expect(localStorage.getItem("lk-graph-edge-style")).toBe("arrow")
  })

  it("相同数据重复构建时不重复执行 ForceAtlas2（走 positionCache）", async () => {
    const uniqueNodes = [
      makeNode({ id: "u1", label: "Alpha", type: "character", path: "/p/a.md", linkCount: 3, community: 0 }),
      makeNode({ id: "u2", label: "", type: "event", path: "/p/b.md", linkCount: 1, community: 1 }),
      makeNode({ id: "u3", label: "  ", type: "foreshadowing", path: "/p/c.md", linkCount: 2, community: 1 }),
    ]
    const uniqueEdges = [
      makeEdge({ source: "u1", target: "u2", weight: 5, relation: "APPEARS_IN" }),
      makeEdge({ source: "u3", target: "u2", weight: 2, relation: "CUSTOM_REL" }),
    ]
    mocks.buildWikiGraph.mockResolvedValue({ nodes: uniqueNodes, edges: uniqueEdges, communities: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT, graphColorMode: "type" })
    const { rerender } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    // 布局 effect 滞后于容器渲染是 React 异步语义（非产品缺陷）：等待布局落定
    // 后再断言次数。次数语义未放宽（仍精确 1 次）；超时用文件级
    // asyncUtilTimeout=30s（configure），非无上限重试。
    await waitFor(() => expect(mocks.fa2.assign).toHaveBeenCalledTimes(1))
    // 改变 colorMode 触发 GraphLoader effect 重跑，但 dataKey 未变 → 跳过布局
    setState({ graphColorMode: "community" })
    await act(async () => {
      rerender(<GraphView />)
    })
    expect(mocks.fa2.assign).toHaveBeenCalledTimes(1)
    const graph = (await waitForGraph()) as {
      getNodeAttribute: (n: string, k: string) => unknown
    }
    // community 配色已生效
    expect(graph.getNodeAttribute("u1", "color")).toBeTruthy()
    // 节点位置来自缓存
    expect(graph.getNodeAttribute("u1", "x")).toBeTypeOf("number")
  })

  it("单节点图谱跳过 ForceAtlas2", async () => {
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [makeNode({ id: "solo", label: "Solo", type: "character", path: "/p/test/wiki/chapters/solo.md", linkCount: 0, community: 0 })],
      edges: [],
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT })
    const { unmount } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    expect(mocks.fa2.assign).not.toHaveBeenCalled()
    unmount()
  })

  it("伏笔模式按 tracker 状态着色", async () => {
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        makeNode({ id: "fo:planted", label: "埋线", type: "foreshadowing", path: "/p/test/wiki/events/fo.md", linkCount: 1, community: 0 }),
        makeNode({ id: "fo:unknown", label: "未知状态", type: "foreshadowing", path: "/p/test/wiki/events/fo2.md", linkCount: 1, community: 0 }),
        makeNode({ id: "ch:1", label: "第一章", type: "chapter", path: "/p/test/wiki/chapters/1.md", linkCount: 1, community: 0 }),
      ],
      edges: [makeEdge({ source: "fo:planted", target: "ch:1", weight: 1, relation: "ADVANCES_FORESHADOWING" })],
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({
      items: [
        { name: "埋线", status: "planted" },
        { name: "未知状态", status: "odd-status" },
      ],
      lastUpdated: "",
    })
    setState({ project: PROJECT, graphMode: "foreshadowing" })
    const { unmount } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    const graph = (await waitForGraph()) as { getNodeAttribute: (n: string, k: string) => unknown }
    await waitFor(() => {
      expect(graph.getNodeAttribute("fo:planted", "color")).toBe("#f59e0b")
      expect(graph.getNodeAttribute("fo:unknown", "color")).toBe("#fb923c")
    })
    unmount()
  })

  it("graphMode 变化重挂 Sigma 并保留注册", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    const { rerender } = await renderLoadedGraph()
    setState({ graphMode: "character" })
    await act(async () => {
      rerender(<GraphView />)
    })
    expect(screen.getByTestId("sigma-container")).toBeTruthy()
    expect(mocks.state.setRefreshGraph).toHaveBeenCalled()
  })
})

describe("GraphView — Sigma 事件与交互", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("点击节点打开对应档案页；未知节点忽略；读取失败仅记录错误", async () => {
    mocks.readFile.mockResolvedValue("file content")
    await renderLoadedGraph()
    fireSigmaEvent("clickNode", { node: "n1" })
    await waitFor(() => {
      expect(mocks.readFile).toHaveBeenCalledWith("/p/test/wiki/chapters/alpha.md")
    })
    expect(mocks.state.setSelectedFile).toHaveBeenCalledWith("/p/test/wiki/chapters/alpha.md")
    expect(mocks.state.setFileContent).toHaveBeenCalledWith("file content")
    // P2：无标题正文回退节点 label 定位
    expect(mocks.state.setPendingEditorHighlight).toHaveBeenCalledWith({
      path: "/p/test/wiki/chapters/alpha.md",
      text: "Alpha",
      nonce: expect.any(Number),
    })
    // A：单击留在图谱视图（探图不被打断），只预写定位请求
    expect(mocks.state.setActiveView).not.toHaveBeenCalled()
    // 未知节点 → 直接返回
    fireSigmaEvent("clickNode", { node: "missing" })
    expect(mocks.readFile).toHaveBeenCalledTimes(1)
    // 读取失败 → console.error
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.readFile.mockRejectedValue(new Error("read failed"))
    fireSigmaEvent("clickNode", { node: "n1" })
    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalled()
    })
    errorSpy.mockRestore()
  })

  it("点击节点附带首标题定位高亮（P2 高亮→原文）", async () => {
    mocks.readFile.mockResolvedValue("# Beta\n\n正文段落")
    vi.mocked(mocks.state.setActiveView).mockClear()
    await renderLoadedGraph()
    fireSigmaEvent("clickNode", { node: "n1" })
    await waitFor(() => {
      expect(mocks.state.setPendingEditorHighlight).toHaveBeenCalledWith({
        path: "/p/test/wiki/chapters/alpha.md",
        text: "Beta",
        nonce: expect.any(Number),
      })
    })
    // A：单击不切视图
    expect(mocks.state.setActiveView).not.toHaveBeenCalled()
  })

  it("点击节点打开关系抽屉，点击空白关闭（选中态高亮与置灰）", async () => {
    mocks.readFile.mockResolvedValue("file content")
    await renderLoadedGraph()
    expect(screen.queryByTestId("node-inspector-drawer")).toBeNull()

    fireSigmaEvent("clickNode", { node: "n1" })
    await waitFor(() => {
      expect(screen.getByTestId("node-inspector-drawer")).toBeTruthy()
    })
    expect(screen.getByTestId("inspector-node-label").textContent).toContain("Alpha")

    // 选中态：1 度邻居 n2 高亮、无关节点置灰
    const graph = sigma.getGraph() as {
      getNodeAttribute: (id: string, key: string) => unknown
    }
    await waitFor(() => {
      expect(graph.getNodeAttribute("n1", "insightHighlight")).toBe(true)
    })
    expect(graph.getNodeAttribute("n2", "insightHighlight")).toBe(true)
    expect(graph.getNodeAttribute("x:y:z", "dimmed")).toBe(true)

    fireSigmaEvent("clickStage", {})
    await waitFor(() => {
      expect(screen.queryByTestId("node-inspector-drawer")).toBeNull()
    })
  })

  it("hover 离开后选中态置灰不被抹掉（leaveNode 同步恢复基准态）", async () => {
    mocks.readFile.mockResolvedValue("file content")
    await renderLoadedGraph()
    fireSigmaEvent("clickNode", { node: "n1" })
    await waitFor(() => {
      expect(screen.getByTestId("node-inspector-drawer")).toBeTruthy()
    })
    const graph = sigma.getGraph() as {
      getNodeAttribute: (id: string, key: string) => unknown
    }
    await waitFor(() => {
      expect(graph.getNodeAttribute("x:y:z", "dimmed")).toBe(true)
    })

    // 节点间 hover 迁移：sigma 同帧先 leaveNode 再 enterNode（选中 n1，悬停选区外的 x:y:z）。
    fireSigmaEvent("enterNode", { node: "n1" })
    fireSigmaEvent("leaveNode", {})
    fireSigmaEvent("enterNode", { node: "x:y:z" })

    // hover 预览必须存活：x:y:z 的 1 度邻居是 n2，n1 属非邻居 → 置灰。
    // 旧实现（异步 onHoverEnd 重放）会在此处把 n1 的 dimmed 抹掉，本断言即区分点。
    expect(graph.getNodeAttribute("n1", "dimmed")).toBe(true)
    expect(graph.getNodeAttribute("n2", "dimmed")).toBeUndefined()

    // 离开 hover 后恢复选中基准态：n1 高亮、x:y:z 置灰。
    fireSigmaEvent("leaveNode", {})
    expect(graph.getNodeAttribute("n1", "insightHighlight")).toBe(true)
    expect(graph.getNodeAttribute("n1", "dimmed")).toBeUndefined()
    expect(graph.getNodeAttribute("x:y:z", "dimmed")).toBe(true)
  })

  it("点击图例批量高亮会清掉单节点选中（互斥，不允许任一静默失效）", async () => {
    mocks.readFile.mockResolvedValue("file content")
    await renderLoadedGraph()
    fireSigmaEvent("clickNode", { node: "n1" })
    await waitFor(() => {
      expect(screen.getByTestId("node-inspector-drawer")).toBeTruthy()
    })

    // 触发孤立节点批量高亮（图例按钮，data-testid 稳定）
    const orphanButton = screen.getByTestId("graph-orphan-filter-toggle")
    fireEvent.click(orphanButton)
    await waitFor(() => {
      expect(screen.queryByTestId("node-inspector-drawer")).toBeNull()
    })
  })

  it("图谱内搜索框存在并可搜索节点", async () => {
    await renderLoadedGraph()
    const searchInput = screen.getByLabelText(/在图谱中搜索节点/) as HTMLInputElement
    expect(searchInput).toBeTruthy()

    fireEvent.change(searchInput, { target: { value: "Alpha" } })
    await waitFor(() => {
      expect(screen.getAllByRole("option").length).toBeGreaterThan(0)
    })
  })

  it("点击关系项选中对端节点并飞入（需求1 的关键接线）", async () => {
    mocks.readFile.mockResolvedValue("file content")
    await renderLoadedGraph()
    fireSigmaEvent("clickNode", { node: "n1" })
    await waitFor(() => {
      expect(screen.getByTestId("inspector-node-label")).toHaveTextContent("Alpha")
    })

    // n1 -> n2 (APPEARS_IN)：点击关系项后抽屉应切到对端，且相机飞入被调用。
    const drawer = screen.getByTestId("node-inspector-drawer")
    // 抽屉用全量 edges：n1→n2 与 n2→n1 各一条 APPEARS_IN，分别落在出边/入边分组。
    const relationButtons = within(drawer).getAllByText("APPEARS_IN")
    expect(relationButtons.length).toBeGreaterThanOrEqual(2)
    const relationButton = relationButtons[0].closest("button") as HTMLButtonElement
    expect(relationButton).not.toBeNull()
    fireEvent.click(relationButton)

    await waitFor(() => {
      expect(screen.getByTestId("inspector-node-label")).not.toHaveTextContent("Alpha")
    })
    await waitFor(() => {
      expect(sigma.camera.animate).toHaveBeenCalled()
    })
    const calls = sigma.camera.animate.mock.calls
    const animateArgs = calls[calls.length - 1]
    expect(animateArgs?.[1]).toEqual({ duration: 400 })
  })

  it("搜索选中后切焦点并飞入（需求3 的关键接线）", async () => {
    await renderLoadedGraph()
    const searchInput = screen.getByLabelText(/在图谱中搜索节点/) as HTMLInputElement
    fireEvent.change(searchInput, { target: { value: "Alpha" } })
    await waitFor(() => {
      expect(screen.getAllByRole("option").length).toBeGreaterThan(0)
    })

    fireEvent.click(screen.getAllByRole("option")[0])

    await waitFor(() => {
      expect(screen.getByTestId("node-inspector-drawer")).toBeTruthy()
    })
    await waitFor(() => {
      expect(sigma.camera.animate).toHaveBeenCalled()
    })
    expect(screen.getByTestId("inspector-node-label")).toHaveTextContent("Alpha")
  })

  it("双击节点切回正文视图并定位（A 双击跳正文）", async () => {
    mocks.readFile.mockResolvedValue("# Beta\n\n正文段落")
    vi.mocked(mocks.state.setActiveView).mockClear()
    vi.mocked(mocks.state.setPendingEditorHighlight).mockClear()
    await renderLoadedGraph()
    fireSigmaEvent("doubleClickNode", { node: "n1" })
    await waitFor(() => {
      expect(mocks.state.setPendingEditorHighlight).toHaveBeenCalledWith({
        path: "/p/test/wiki/chapters/alpha.md",
        text: "Beta",
        nonce: expect.any(Number),
      })
    })
    expect(mocks.state.setActiveView).toHaveBeenCalledWith("wiki")
  })

  it("节点菜单跳到正文按钮切回正文视图（A 显式按钮）", async () => {
    mocks.readFile.mockResolvedValue("# Beta\n\n正文段落")
    vi.mocked(mocks.state.setActiveView).mockClear()
    vi.mocked(mocks.state.setPendingEditorHighlight).mockClear()
    await renderLoadedGraph()
    fireSigmaEvent("rightClickNode", {
      node: "n1",
      event: { original: new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }) },
      preventSigmaDefault: vi.fn(),
    })
    await waitFor(() => expect(screen.getByTestId("graph-jump-to-editor")).toBeTruthy())
    fireEvent.click(screen.getByTestId("graph-jump-to-editor"))
    await waitFor(() => {
      expect(mocks.state.setActiveView).toHaveBeenCalledWith("wiki")
    })
    expect(mocks.state.setPendingEditorHighlight).toHaveBeenCalledWith({
      path: "/p/test/wiki/chapters/alpha.md",
      text: "Beta",
      nonce: expect.any(Number),
    })
  })

  it("左键拖拽移动节点、释放后点击被抑制", async () => {
    await renderLoadedGraph()
    const graph = (await waitForGraph()) as {
      getNodeAttribute: (n: string, k: string) => unknown
    }
    const preventDefault = vi.fn()
    const preventSigmaDefault = vi.fn()
    const mouseDown = new MouseEvent("mousedown", { button: 0 })
    fireSigmaEvent("downNode", {
      node: "n1",
      event: { original: mouseDown },
      preventSigmaDefault,
    })
    expect(preventDefault).not.toHaveBeenCalled()
    expect(preventSigmaDefault).toHaveBeenCalled()
    expect(graph.getNodeAttribute("n1", "dragging")).toBe(true)
    expect(sigma.container.style.cursor).toBe("grabbing")
    // 移动节点
    fireSigmaEvent("mousemovebody", { x: 50, y: 60 })
    expect(graph.getNodeAttribute("n1", "dragging")).toBe(true)
    // 拖拽后点击被抑制
    fireSigmaEvent("clickNode", { node: "n1" })
    expect(mocks.readFile).not.toHaveBeenCalled()
    // 释放
    fireSigmaEvent("mouseup", {})
    expect(graph.getNodeAttribute("n1", "dragging")).toBeUndefined()
    expect(sigma.container.style.cursor).toBe("default")
    // 无拖拽节点时释放直接返回
    fireSigmaEvent("mouseup", {})
  })

  it("非左键按下不触发拖拽；无拖拽节点时移动直接返回", async () => {
    await renderLoadedGraph()
    const graph = (await waitForGraph()) as { getNodeAttribute: (n: string, k: string) => unknown }
    const preventSigmaDefault = vi.fn()
    const rightDown = new MouseEvent("mousedown", { button: 2 })
    fireSigmaEvent("downNode", {
      node: "n1",
      event: { original: rightDown },
      preventSigmaDefault,
    })
    expect(preventSigmaDefault).not.toHaveBeenCalled()
    expect(graph.getNodeAttribute("n1", "dragging")).not.toBe(true)
    sigma.refresh.mockClear()
    fireSigmaEvent("mousemovebody", { x: 10, y: 10 })
    expect(sigma.refresh).not.toHaveBeenCalled()
  })

  it("触屏拖拽与 touchup 释放", async () => {
    await renderLoadedGraph()
    const graph = (await waitForGraph()) as { getNodeAttribute: (n: string, k: string) => unknown }
    const touch = { clientX: 30, clientY: 40 }
    fireSigmaEvent("downNode", {
      node: "n2",
      event: { original: new MouseEvent("mousedown", { button: 0 }) },
      preventSigmaDefault: vi.fn(),
    })
    fireSigmaEvent("touchmovebody", { touches: [touch], previousTouches: [] })
    expect(graph.getNodeAttribute("n2", "dragging")).toBe(true)
    fireSigmaEvent("touchmovebody", { touches: [], previousTouches: [touch] })
    fireSigmaEvent("touchmovebody", { touches: [], previousTouches: [] })
    fireSigmaEvent("touchup", {})
    expect(graph.getNodeAttribute("n2", "dragging")).toBeUndefined()
  })

  it("右键节点打开上下文菜单；空 nodeId 关闭菜单", async () => {
    await renderLoadedGraph()
    const preventSigmaDefault = vi.fn()
    const mouseEvent = new MouseEvent("contextmenu", { clientX: 100, clientY: 120 })
    fireSigmaEvent("rightClickNode", {
      node: "n1",
      event: { original: mouseEvent },
      preventSigmaDefault,
    })
    expect(preventSigmaDefault).toHaveBeenCalled()
    await waitFor(() => {
      expect(screen.getByText("编辑真实档案页")).toBeTruthy()
    })
    expect(screen.getByText("Alpha")).toBeTruthy()
    expect(screen.getByText("关系")).toBeTruthy()
    fireSigmaEvent("rightClickStage", {})
    await waitFor(() => {
      expect(screen.queryByText("编辑真实档案页")).toBeNull()
    })
  })

  it("节点悬停高亮邻居、离开恢复；拖拽中 leave 提前返回", async () => {
    await renderLoadedGraph()
    const graph = (await waitForGraph()) as {
      getNodeAttribute: (n: string, k: string) => unknown
    }
    fireSigmaEvent("enterNode", { node: "n1" })
    expect(graph.getNodeAttribute("n1", "hovering")).toBe(true)
    expect(graph.getNodeAttribute("n2", "dimmed")).toBeUndefined()
    expect(graph.getNodeAttribute("x:y:z", "dimmed")).toBe(true)
    expect(sigma.container.style.cursor).toBe("pointer")
    fireSigmaEvent("downNode", {
      node: "n1",
      event: { original: new MouseEvent("mousedown", { button: 0 }) },
      preventSigmaDefault: vi.fn(),
    })
    fireSigmaEvent("leaveNode", {})
    expect(graph.getNodeAttribute("n1", "hovering")).toBe(true)
    fireSigmaEvent("mouseup", {})
    fireSigmaEvent("leaveNode", {})
    expect(graph.getNodeAttribute("n1", "hovering")).toBeUndefined()
    expect(graph.getNodeAttribute("x:y:z", "dimmed")).toBeUndefined()
    expect(sigma.container.style.cursor).toBe("default")
  })
})

describe("GraphView — 过滤器 / 图例 / 缩放 / 布局", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("过滤器面板：maxLinks 输入、节点类型开关、重置", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    const { unmount } = await renderLoadedGraph({ graphShowFilters: true })
    // maxLinks 有效输入 → 隐藏 linkCount > 2 的节点
    const maxLinksInput = screen.getByPlaceholderText("全部")
    fireEvent.change(maxLinksInput, { target: { value: "2" } })
    await waitFor(() => {
      const calls = (mocks.state.setGraphStats as unknown as ReturnType<typeof vi.fn>).mock.calls
      const last = calls[calls.length - 1]?.[0] as { filteredNodeCount: number }
      expect(last.filteredNodeCount).toBe(2)
    })
    // 清空 → undefined
    fireEvent.change(maxLinksInput, { target: { value: "" } })
    // 非法输入 → undefined
    fireEvent.change(maxLinksInput, { target: { value: "abc" } })
    // 节点类型 checkbox：character（typeCounts 中存在）
    const checkboxes = screen.getAllByRole("checkbox")
    const charCheckbox = checkboxes.find((cb) =>
      cb.closest("label")?.textContent?.includes("人物"),
    )
    expect(charCheckbox).toBeTruthy()
    fireEvent.click(charCheckbox!)
    // 隐藏类型后图例出现 graph.hidden 徽标
    await waitFor(() => {
      expect(screen.getByText("已隐藏")).toBeTruthy()
    })
    // 重置
    fireEvent.click(screen.getByText("重置"))
    await waitFor(() => {
      expect(screen.queryByText("已隐藏")).toBeNull()
    })
    unmount()
  })

  // R7 同款（2026-09-08）：全量并发下 sigma 渲染时序偶发击穿（隔离跑绿已证无产品缺陷）
  it("节点上下文菜单：隐藏节点进入隐藏清单并可恢复", { retry: 2 }, async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    const { unmount } = await renderLoadedGraph({ graphShowFilters: true })
    fireSigmaEvent("rightClickNode", {
      node: "n1",
      event: { original: new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }) },
      preventSigmaDefault: vi.fn(),
    })
    await waitFor(() => {
      expect(screen.getByText("隐藏此节点")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("隐藏此节点"))
    await waitFor(() => {
      expect(screen.getByText("已隐藏节点")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("显示"))
    await waitFor(() => {
      expect(screen.queryByText("已隐藏节点")).toBeNull()
    })
    unmount()
  })

  it("节点菜单：编辑真实档案页（文件存在）", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    mocks.fileExists.mockResolvedValue(true)
    mocks.readFile.mockResolvedValue("existing content")
    const { unmount } = await renderLoadedGraph()
    fireSigmaEvent("rightClickNode", {
      node: "n1",
      event: { original: new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }) },
      preventSigmaDefault: vi.fn(),
    })
    await waitFor(() => expect(screen.getByText("编辑真实档案页")).toBeTruthy())
    fireEvent.click(screen.getByText("编辑真实档案页"))
    await waitFor(() => {
      expect(mocks.state.setActiveView).toHaveBeenCalledWith("sources")
    })
    expect(mocks.state.setSelectedFile).toHaveBeenCalledWith("/p/test/wiki/characters/Alpha.md")
    expect(mocks.state.setFileContent).toHaveBeenCalledWith("existing content")
    expect(mocks.createDirectory).not.toHaveBeenCalled()
    unmount()
  })

  it("节点菜单：编辑真实档案页（文件不存在 → 创建并 bumpDataVersion）", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    mocks.fileExists.mockResolvedValue(false)
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "/p/test/wiki/characters/Alpha.md",
      pageId: "alpha",
      title: "Alpha",
      content: "# 模板内容",
    })
    const { unmount } = await renderLoadedGraph()
    fireSigmaEvent("rightClickNode", {
      node: "n1",
      event: { original: new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }) },
      preventSigmaDefault: vi.fn(),
    })
    await waitFor(() => expect(screen.getByText("编辑真实档案页")).toBeTruthy())
    fireEvent.click(screen.getByText("编辑真实档案页"))
    await waitFor(() => {
      expect(mocks.createDirectory).toHaveBeenCalledWith("/p/test/wiki/characters")
    })
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith("/p/test/wiki/characters/Alpha.md", "# 模板内容")
    expect(mocks.state.bumpDataVersion).toHaveBeenCalled()
    expect(mocks.state.setActiveView).toHaveBeenCalledWith("sources")
    unmount()
  })

  it("图例：类型模式小说节点分段、悬停、双击切换、显示全部、折叠", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        ...BASIC_NODES,
        makeNode({ id: "ent:1", label: "实体X", type: "entity", path: "/p/test/wiki/entities/e1.md", linkCount: 0, community: 0 }),
      ],
      edges: BASIC_EDGES,
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT, novelMode: true })
    const { unmount } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    expect(screen.getByText("小说节点类型")).toBeTruthy()
    expect(screen.getByText("基础节点类型")).toBeTruthy()
    const legendItem = screen.getByText("人物")
    fireEvent.mouseEnter(legendItem)
    fireEvent.mouseLeave(legendItem)
    fireEvent.doubleClick(legendItem)
    await waitFor(() => {
      expect(screen.getByText("已隐藏")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("显示全部"))
    await waitFor(() => {
      expect(screen.queryByText("已隐藏")).toBeNull()
    })
    fireEvent.click(screen.getByTitle("收起图例"))
    await waitFor(() => {
      expect(screen.queryByText("小说节点类型")).toBeNull()
    })
    fireEvent.click(screen.getByTitle("展开图例"))
    expect(screen.getByText("小说节点类型")).toBeTruthy()
    unmount()
  })

  it("图例：非小说模式仅基础类型；社区模式渲染社区列表与低内聚标记", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: BASIC_NODES,
      edges: BASIC_EDGES,
      communities: [
        { id: 0, nodeCount: 2, topNodes: ["Alpha"], cohesion: 0.9 },
        { id: 1, nodeCount: 5, topNodes: ["Lonely"], cohesion: 0.05 },
        { id: 2, nodeCount: 1, topNodes: [], cohesion: 0.5 },
      ],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT, novelMode: false, graphColorMode: "community" })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    expect(screen.getByText("Alpha")).toBeTruthy()
    expect(screen.getByText("Lonely")).toBeTruthy()
    expect(screen.getByTitle(/凝聚度偏低/)).toBeTruthy()
    // 低内聚标记具备可访问名（role=img + aria-label），不只依赖颜色/"!"字形
    expect(screen.getByRole("img", { name: /凝聚度偏低/ })).toBeTruthy()
    expect(screen.getByText(/簇 /)).toBeTruthy()
    unmount()
  })

  it("缩放控件触发相机动画", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    const { unmount } = await renderLoadedGraph()
    const container = screen.getByTestId("sigma-container")
    const buttons = within(container).getAllByRole("button")
    expect(buttons.length).toBe(3)
    fireEvent.click(buttons[0])
    expect(sigma.camera.animatedZoom).toHaveBeenCalledWith({ duration: 200 })
    fireEvent.click(buttons[1])
    expect(sigma.camera.animatedUnzoom).toHaveBeenCalledWith({ duration: 200 })
    fireEvent.click(buttons[2])
    expect(sigma.camera.animatedReset).toHaveBeenCalledWith({ duration: 300 })
    unmount()
  })

  it("布局变化（selectedFile）不再重挂载：同一容器持续渲染、无遮罩", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    const { rerender } = await renderLoadedGraph()
    const before = screen.getByTestId("sigma-container")
    expect(screen.queryByText("调整中...")).toBeNull()
    setState({ selectedFile: "/p/test/wiki/chapters/alpha.md" })
    await act(async () => {
      rerender(<GraphView />)
    })
    // 防抖 refresh 不 remount：同一容器实例持续渲染，相机位姿保留
    expect(screen.getByTestId("sigma-container")).toBe(before)
    expect(screen.queryByText("调整中...")).toBeNull()
  })

  it("面板拖拽不再重挂载：容器持续存在且无遮罩", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    await renderLoadedGraph()
    const before = screen.getByTestId("sigma-container")
    document.body.dataset.panelResizing = "true"
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId("sigma-container")).toBe(before)
    expect(screen.queryByText("调整中...")).toBeNull()
    document.body.dataset.panelResizing = "false"
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId("sigma-container")).toBe(before)
    expect(screen.queryByText("调整中...")).toBeNull()
  })
})

describe("GraphView — 节点编辑与保存（文档模式）", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })


  /** 文档模式：切到「重要角色」分组并展开林烬 */
  async function openLinJinNode() {
    fireEvent.click(screen.getByText("重要角色 1"))
    await waitFor(() => {
      expect(screen.getByText(/林烬/)).toBeTruthy()
    })
    fireEvent.click(screen.getByText(/林烬/).closest("button")!)
    await waitFor(() => {
      expect(screen.getByText("编辑档案")).toBeTruthy()
    })
  }

  function currentTextarea(): HTMLTextAreaElement {
    return (() => { const t = screen.getAllByRole("textbox"); return t[t.length - 1] })() as HTMLTextAreaElement
  }

  it("编辑节点（文件已存在），保存成功（无 embedding）", async () => {
    mocks.fileExists.mockResolvedValue(true)
    mocks.readFile.mockResolvedValue("# Alpha\n\n旧内容")
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "/p/test/wiki/characters/Alpha.md",
      pageId: "alpha",
      title: "Alpha",
      content: "# Alpha\n\n正文",
    })
    const { unmount } = await renderDocumentView()
    // 展开林烬 → 编辑按钮
    await openLinJinNode()
    fireEvent.click(screen.getByText("编辑档案"))
    await waitFor(() => {
      expect(screen.getByText(/正在编辑/)).toBeTruthy()
    })
    expect(screen.getByText(/档案路径/)).toBeTruthy()
    const textarea = currentTextarea()
    fireEvent.change(textarea, { target: { value: "# Alpha\n\n新内容" } })
    expect(screen.getByText("保存后会写入真实 wiki 档案页，并刷新图谱、脑图与可用检索内容。")).toBeTruthy()
    fireEvent.click(screen.getByText("保存档案"))
    await waitFor(() => {
      expect(mocks.writeFileAtomic).toHaveBeenCalledWith("/p/test/wiki/characters/Alpha.md", "# Alpha\n\n新内容")
    })
    expect(mocks.createDirectory).toHaveBeenCalledWith("/p/test/wiki/characters")
    expect(mocks.embedPage).not.toHaveBeenCalled()
    expect(mocks.state.bumpDataVersion).toHaveBeenCalled()
    expect(mocks.state.setFileContent).toHaveBeenCalledWith("# Alpha\n\n新内容")
    await waitFor(() => {
      expect(screen.getByText("已保存到真实档案页，图谱和脑图将自动刷新。")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("取消编辑"))
    await waitFor(() => {
      expect(screen.queryByText(/正在编辑/)).toBeNull()
    })
    unmount()
  })

  it("保存节点编辑时启用 embedding（动态导入 embedPage）", async () => {
    mocks.fileExists.mockResolvedValue(true)
    mocks.readFile.mockResolvedValue("# Alpha\n\n正文")
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "/p/test/wiki/characters/Alpha.md",
      pageId: "alpha",
      title: "Alpha",
      content: "# Alpha\n\n正文",
    })
    setState({ embeddingConfig: { enabled: true, model: "m" } })
    const { unmount } = await renderDocumentView()
    await openLinJinNode()
    fireEvent.click(screen.getByText("编辑档案"))
    await waitFor(() => expect(currentTextarea()).toBeTruthy())
    fireEvent.change(currentTextarea(), { target: { value: "# Alpha\n\n正文 v2" } })
    fireEvent.click(screen.getByText("保存档案"))
    await waitFor(() => {
      expect(mocks.embedPage).toHaveBeenCalledWith(
        "/p/test",
        "alpha",
        "Alpha",
        "# Alpha\n\n正文 v2",
        { enabled: true, model: "m" },
      )
    })
    await waitFor(() => {
      expect(screen.getByText("已保存到真实档案页，并已更新向量索引。")).toBeTruthy()
    })
    unmount()
  })

  it("保存失败显示错误状态", async () => {
    mocks.fileExists.mockResolvedValue(true)
    mocks.readFile.mockResolvedValue("# Alpha\n\n正文")
    mocks.writeFileAtomic.mockRejectedValue(new Error("disk full"))
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "/p/test/wiki/characters/Alpha.md",
      pageId: "alpha",
      title: "Alpha",
      content: "# Alpha\n\n正文",
    })
    const { unmount } = await renderDocumentView()
    await openLinJinNode()
    fireEvent.click(screen.getByText("编辑档案"))
    await waitFor(() => expect(currentTextarea()).toBeTruthy())
    fireEvent.click(screen.getByText("保存档案"))
    await waitFor(() => {
      expect(screen.getByText("保存节点档案页失败：disk full")).toBeTruthy()
    })
    unmount()
  })

  it("编辑时点击风险状态按钮同步写入编辑内容", async () => {
    mocks.fileExists.mockResolvedValue(true)
    mocks.readFile.mockResolvedValue("# 秘密A\n\n正文")
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "/p/test/wiki/secrets/sc1.md",
      pageId: "sc1",
      title: "秘密A",
      content: "# 秘密A\n\n正文",
    })
    const { unmount } = await renderDocumentView()
    // 展开 秘密A（默认分组：剧情事件）
    fireEvent.click(screen.getByText(/秘密A/).closest("button")!)
    await waitFor(() => expect(screen.getByText("编辑档案")).toBeTruthy())
    fireEvent.click(screen.getByText("编辑档案"))
    await waitFor(() => expect(currentTextarea()).toBeTruthy())
    const textarea = currentTextarea()
    expect(textarea.value).toBe("# 秘密A\n\n正文")
    // 点击风险状态按钮（未揭露 → 部分揭露）
    const stateBtn = [...screen.getAllByText("未揭露")].find((el) => el.closest("button") && !el.closest("select"))!
    fireEvent.click(stateBtn)
    await waitFor(() => {
      expect(textarea.value).toBe("# 秘密A\n\n状态：部分揭露\n\n正文")
    })
    unmount()
  })

  it("编辑节点时文件不存在 → 使用模板内容", async () => {
    mocks.fileExists.mockResolvedValue(false)
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "/p/test/wiki/characters/Alpha.md",
      pageId: "alpha",
      title: "Alpha",
      content: "# 模板标题",
    })
    const { unmount } = await renderDocumentView()
    await openLinJinNode()
    fireEvent.click(screen.getByText("编辑档案"))
    await waitFor(() => {
      expect(currentTextarea().value).toBe("# 模板标题")
    })
    unmount()
  })
})

describe("GraphView — 文档模式 DocumentGraphView", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("筛选为空渲染暂无节点提示与禁用按钮", async () => {
    const { unmount } = await renderDocumentView()
    expect(screen.getByText("当前显示 5 / 5 个节点")).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText("搜索节点标题或来源路径"), { target: { value: "zzz" } })
    await waitFor(() => {
      expect(screen.getByText("当前筛选下暂无节点。")).toBeTruthy()
    })
    expect(screen.getByText("全部展开").closest("button")).toBeDisabled()
    expect(screen.getByText("全部收起").closest("button")).toBeDisabled()
    unmount()
  })

  it("风险统计、快捷筛选、分组切换与清除筛选", async () => {
    const { unmount } = await renderDocumentView()
    // 风险统计项（统计卡 + 快捷筛选区同名 → getAllByText）
    expect(screen.getAllByText("未揭露秘密").length).toBeGreaterThan(0)
    expect(screen.getAllByText("未回收伏笔").length).toBeGreaterThan(0)
    expect(screen.getAllByText("待推进冲突").length).toBeGreaterThan(0)
    expect(screen.getByText(/共 3 项待处理/)).toBeTruthy()
    // 快捷筛选（统计卡 + 快捷筛选区同名 → 取最后一个）
    const quick = screen.getAllByText("未揭露秘密")
    fireEvent.click(quick[quick.length - 1])
    await waitFor(() => {
      expect(screen.getByText("清除筛选")).toBeTruthy()
    })
    // 再次点击 → 取消
    fireEvent.click(screen.getAllByText("未揭露秘密")[quick.length - 1])
    await waitFor(() => {
      expect(screen.queryByText("清除筛选")).toBeNull()
    })
    // 分组切换：重要角色
    fireEvent.click(screen.getByText("重要角色 1"))
    await waitFor(() => {
      expect(screen.getByText("当前分类暂无待处理风险项。")).toBeTruthy()
    })
    expect(screen.getByText(/林烬/)).toBeTruthy()
    // 返回剧情事件
    fireEvent.click(screen.getByText("剧情事件 5"))
    unmount()
  })

  it("筛选器：类型/状态/排序/搜索/隐藏无关系/孤立切换/展开收起", async () => {
    const { unmount } = await renderDocumentView()
    // 排序
    fireEvent.change(screen.getByDisplayValue("默认顺序"), { target: { value: "links-desc" } })
    fireEvent.change(screen.getByDisplayValue("关联最多"), { target: { value: "links-asc" } })
    fireEvent.change(screen.getByDisplayValue("关联最少"), { target: { value: "title" } })
    // 类型筛选：秘密
    fireEvent.change(screen.getByDisplayValue("全部类型"), { target: { value: "secret" } })
    await waitFor(() => {
      expect(screen.getByText(/秘密A/)).toBeTruthy()
    })
    expect(screen.queryByText(/大战/)).toBeNull()
    fireEvent.change(screen.getByDisplayValue("秘密"), { target: { value: "all" } })
    // 状态筛选：未回收（伏笔）
    fireEvent.change(screen.getByDisplayValue("全部状态"), { target: { value: "未回收" } })
    await waitFor(() => {
      expect(screen.getByText(/伏笔A/)).toBeTruthy()
    })
    fireEvent.change(screen.getByDisplayValue("未回收"), { target: { value: "all" } })
    // 搜索
    const search = screen.getByPlaceholderText("搜索节点标题或来源路径")
    fireEvent.change(search, { target: { value: "伏笔" } })
    await waitFor(() => {
      expect(screen.getByText(/伏笔A/)).toBeTruthy()
    })
    expect(screen.queryByText(/大战/)).toBeNull()
    fireEvent.change(search, { target: { value: "" } })
    // 隐藏无关系节点 → cf:1 无可见边被隐藏
    const hideUnrelated = screen.getByText("隐藏无关系节点").closest("label")!.querySelector("input")!
    fireEvent.click(hideUnrelated)
    await waitFor(() => {
      expect(screen.queryByText(/冲突A/)).toBeNull()
    })
    // 关闭隐藏无关系，再只看孤立节点（cf:1 在筛选后孤立）
    fireEvent.click(hideUnrelated)
    fireEvent.click(screen.getByText("只看孤立节点"))
    await waitFor(() => {
      expect(screen.getByText(/冲突A/)).toBeTruthy()
    })
    expect(screen.getByText("当前显示 1 / 5 个节点")).toBeTruthy()
    // 再叠加类型筛选 → 孤立空态（剧情事件组无 character，用 event 类型）
    fireEvent.change(screen.getByDisplayValue("全部类型"), { target: { value: "event" } })
    await waitFor(() => {
      expect(screen.getByText("当前分类暂无孤立节点。")).toBeTruthy()
    })
    fireEvent.change(screen.getByDisplayValue("事件"), { target: { value: "all" } })
    // 取消孤立
    fireEvent.click(screen.getByText("只看孤立节点"))
    // 全部展开 / 全部收起
    fireEvent.click(screen.getByText("全部展开"))
    fireEvent.click(screen.getByText("全部收起"))
    unmount()
  })

  it("节点展开：关系摘要、相关事件、技术信息", async () => {
    const { unmount } = await renderDocumentView()
    // 林烬在「重要角色」分组，先切换
    fireEvent.click(screen.getByText("重要角色 1"))
    await waitFor(() => {
      expect(screen.getByText(/林烬/)).toBeTruthy()
    })
    fireEvent.click(screen.getByText(/林烬/).closest("button")!)
    await waitFor(() => {
      expect(screen.getByText("关系摘要")).toBeTruthy()
    })
    // 大战同时出现在关系摘要与相关事件列表
    expect(screen.getAllByText(/大战/).length).toBeGreaterThan(0)
    // 相关事件（事件/章节邻居）
    expect(screen.getByText(/第一章：出场于/)).toBeTruthy()
    // 技术信息 details
    fireEvent.click(screen.getByText("技术信息"))
    expect(screen.getByText(/节点类型：/)).toBeTruthy()
    expect(screen.getByText(/关联数量：/)).toBeTruthy()
    expect(screen.getByText(/来源路径：/)).toBeTruthy()
    unmount()
  })

  it("事件节点展开：相关事件空态与关系表格（方向/权重）", async () => {
    const { unmount } = await renderDocumentView()
    fireEvent.click(screen.getByText(/大战/).closest("button")!)
    await waitFor(() => {
      expect(screen.getByText("暂无直接关联事件。")).toBeTruthy()
    })
    const table = screen.getByRole("table")
    expect(within(table).getByText("指向对方")).toBeTruthy()
    expect(within(table).getByText("林烬")).toBeTruthy()
    expect(within(table).getByText("出场于")).toBeTruthy()
    unmount()
  })

  it("孤立节点展开：关系摘要与关系网络空态", async () => {
    const { unmount } = await renderDocumentView()
    fireEvent.click(screen.getByText(/冲突A/).closest("button")!)
    await waitFor(() => {
      expect(screen.getByText("暂无可用于写作参考的关系摘要。")).toBeTruthy()
    })
    expect(screen.getByText("暂无已记录关系。")).toBeTruthy()
    // 风险标签徽标（冲突 → 需推进）与状态按钮（待推进）
    expect(screen.getByText("需推进")).toBeTruthy()
    const pendingBtn = [...screen.getAllByText("待推进")].find((el) => el.closest("button") && !el.closest("select"))!
    expect(pendingBtn).toBeTruthy()
    unmount()
  })

  it("风险状态循环与变更历史时间格式", async () => {
    const { unmount } = await renderDocumentView()
    // 秘密A：未揭露 → 部分揭露 → 已揭露
    const stateBtn = [...screen.getAllByText("未揭露")].find((el) => el.closest("button") && !el.closest("select"))!
    fireEvent.click(stateBtn)
    await waitFor(() => {
      expect([...screen.getAllByText("部分揭露")].some((el) => el.closest("button"))).toBe(true)
    })
    fireEvent.click([...screen.getAllByText("部分揭露")].find((el) => el.closest("button") && !el.closest("select"))!)
    await waitFor(() => {
      expect([...screen.getAllByText("已揭露")].some((el) => el.closest("button"))).toBe(true)
    })
    // 展开秘密A → 状态变更记录
    fireEvent.click(screen.getByText(/秘密A/).closest("button")!)
    await waitFor(() => {
      expect(screen.getByText("状态变更记录")).toBeTruthy()
    })
    expect(screen.getByText(/未揭露 → 部分揭露/)).toBeTruthy()
    expect(screen.getByText(/部分揭露 → 已揭露/)).toBeTruthy()
    unmount()
  })

  it("导出风险报告写入文件", async () => {
    const { unmount } = await renderDocumentView()
    fireEvent.click(screen.getByText("导出报告"))
    await waitFor(() => {
      expect(mocks.writeFileAtomic).toHaveBeenCalled()
    })
    const [reportPath] = mocks.writeFileAtomic.mock.calls[0] as [string, string]
    expect(reportPath).toBe("/p/test/wiki/risk-report.md")
    unmount()
  })

  /** 与 renderDocumentView 相同环境，但允许注入自定义节点/边（分页用例） */
  async function renderDocumentViewWith(nodes: GraphNode[], edges: GraphEdge[] = []) {
    mocks.buildWikiGraph.mockResolvedValue({ nodes, edges, communities: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT, graphDisplayMode: "document" })
    const utils = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("小说图谱文档")).toBeTruthy()
    })
    return utils
  }

  /** 同组（剧情事件）21+ 个 secret 节点：默认排序保持插入序 → 第 21 个落在第 2 页 */
  function makeSecretPageNodes(count: number): GraphNode[] {
    return Array.from({ length: count }, (_, i) =>
      makeNode({
        id: `sc:p${i + 1}`,
        label: `分页秘密${String(i + 1).padStart(2, "0")}`,
        type: "secret",
        path: `/p/test/wiki/secrets/p${i + 1}.md`,
        linkCount: 1,
        community: 0,
      }),
    )
  }

  it("短列表（≤20 节点）不渲染分页控件", async () => {
    const { unmount } = await renderDocumentView()
    expect(screen.queryByTestId("pagination")).toBeNull()
    unmount()
  })

  it("长列表分页：21 节点出现分页、翻页编号连续、风险标签循环不重置页码、筛选回第 1 页", async () => {
    const { unmount } = await renderDocumentViewWith(makeSecretPageNodes(21))
    expect(screen.getByText("剧情事件 21")).toBeTruthy()
    // 首页 20 条，编号全局连续（1.1 … 1.20）
    expect(screen.getByTestId("pagination")).toBeTruthy()
    expect(screen.getByText("1.1 分页秘密01")).toBeTruthy()
    expect(screen.getByText("1.20 分页秘密20")).toBeTruthy()
    expect(screen.queryByText(/分页秘密21/)).toBeNull()
    // 翻到第 2 页：编号跨页连续（1.21）
    fireEvent.click(screen.getByTestId("pagination-next"))
    await waitFor(() => {
      expect(screen.getByText("1.21 分页秘密21")).toBeTruthy()
    })
    expect(screen.queryByText(/分页秘密01/)).toBeNull()
    // 循环第 2 页卡片风险标签（riskStateOverrides 变化）→ 不重置页码
    const stateBtn = [...screen.getAllByText("未揭露")].find((el) => el.closest("button") && !el.closest("select"))!
    fireEvent.click(stateBtn)
    await waitFor(() => {
      expect([...screen.getAllByText("部分揭露")].some((el) => el.closest("button"))).toBe(true)
    })
    expect(screen.getByText("1.21 分页秘密21")).toBeTruthy()
    // 搜索筛选 → 回到第 1 页，单页结果控件自动隐藏
    fireEvent.change(screen.getByPlaceholderText("搜索节点标题或来源路径"), { target: { value: "分页秘密01" } })
    await waitFor(() => {
      expect(screen.getByText("1.1 分页秘密01")).toBeTruthy()
    })
    expect(screen.queryByTestId("pagination")).toBeNull()
    unmount()
  })

  it("编辑跳转跨页可达：编辑请求挂起期间翻页，editingNode 落地后列表自动回到目标页", async () => {
    let resolveFileExists!: (value: boolean) => void
    mocks.fileExists.mockImplementation(() => new Promise<boolean>((resolve) => { resolveFileExists = resolve }))
    mocks.readFile.mockResolvedValue("# 分页秘密05\n\n正文")
    const { unmount } = await renderDocumentViewWith(makeSecretPageNodes(21))
    // 展开第 1 页「分页秘密05」并点击编辑（编辑流程因 fileExists 挂起）
    fireEvent.click(screen.getByText(/分页秘密05/).closest("button")!)
    await waitFor(() => {
      expect(screen.getByText("编辑档案")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("编辑档案"))
    // 编辑尚未落地 → 翻到第 2 页
    fireEvent.click(screen.getByTestId("pagination-next"))
    await waitFor(() => {
      expect(screen.getByText("1.21 分页秘密21")).toBeTruthy()
    })
    // 编辑完成 → editingNode（全局序号 5）触发跨页跳转回第 1 页并滚动
    await act(async () => {
      resolveFileExists(true)
    })
    await waitFor(() => {
      expect(screen.getByText("1.5 分页秘密05")).toBeTruthy()
    })
    expect(screen.getByText(/正在编辑/)).toBeTruthy()
    expect(screen.queryByText(/分页秘密21/)).toBeNull()
    unmount()
  })
})

describe("GraphView — 思维导图模式", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("渲染嵌套分支（含子节点与叶子）", async () => {
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        makeNode({ id: "n1", label: "角色页", type: "character", path: "/p/a.md", linkCount: 2, community: 0 }),
        makeNode({ id: "n2", label: "林烬", type: "character", path: "/p/b.md", linkCount: 1, community: 0 }),
        makeNode({ id: "n3", label: "事件", type: "event", path: "/p/c.md", linkCount: 1, community: 0 }),
      ],
      edges: [makeEdge({ source: "n2", target: "n3", weight: 1, relation: "APPEARS_IN" })],
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT, graphDisplayMode: "mindmap" })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("小说图谱")).toBeTruthy()
    })
    expect(screen.getAllByText("人物").length).toBeGreaterThan(0)
    expect(screen.getByText("角色页")).toBeTruthy()
    expect(screen.getByText("林烬")).toBeTruthy()
    unmount()
  }, 60_000)

  it("工具条一键收展，连接线轨道与折叠徽标齐备", async () => {
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        makeNode({ id: "n1", label: "角色页", type: "character", path: "/p/a.md", linkCount: 2, community: 0 }),
        makeNode({ id: "n2", label: "林烬", type: "character", path: "/p/b.md", linkCount: 1, community: 0 }),
        makeNode({ id: "n3", label: "事件", type: "event", path: "/p/c.md", linkCount: 1, community: 0 }),
      ],
      edges: [makeEdge({ source: "n2", target: "n3", weight: 1, relation: "APPEARS_IN" })],
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT, graphDisplayMode: "mindmap" })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("mindmap-toolbar")).toBeTruthy()
    })
    expect(screen.getByText("全部展开")).toBeTruthy()
    expect(screen.getByText("全部收起")).toBeTruthy()
    // 连接线轨道：根 + 两个分组各一条
    expect(screen.getAllByTestId("mindmap-connector-rail").length).toBeGreaterThan(0)
    // 折叠开关带子节点数徽标（根下 2 个分组）
    const rootToggle = screen.getByTestId("mindmap-collapse-toggle-root")
    expect(rootToggle.textContent).toContain("2")
    expect(rootToggle.getAttribute("aria-expanded")).toBe("true")
    // 折叠根 → 子树隐藏
    fireEvent.click(rootToggle)
    expect(screen.queryByText("角色页")).toBeNull()
    expect(rootToggle.getAttribute("aria-expanded")).toBe("false")
    // 工具条一键展开 → 恢复
    fireEvent.click(screen.getByText("全部展开"))
    await waitFor(() => {
      expect(screen.getByText("角色页")).toBeTruthy()
    })
    // 一键收起 → 全树折叠
    fireEvent.click(screen.getByText("全部收起"))
    await waitFor(() => {
      expect(screen.queryByText("角色页")).toBeNull()
    })
    unmount()
  }, 60_000)

  it("胶囊卡片点击透传 onNodeClick", async () => {
    const clicked: string[] = []
    const { unmount } = render(
      <MindMapGraphView
        mindMap={[{ id: "r", label: "根", children: [{ id: "c1", label: "叶子", nodeType: "character", children: [] }] }]}
        onNodeClick={(node) => { clicked.push(node.id) }}
      />,
    )
    fireEvent.click(screen.getByText("叶子"))
    expect(clicked).toEqual(["c1"])
    unmount()
  }, 60_000)
})

describe("GraphView — 覆盖补充：Sigma 配置与边界分支", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("覆盖标签模式、边样式、关系标签与 reducer 视觉分支", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    const { rerender } = await renderLoadedGraph({
      graphMode: "storyline",
      labelDisplayMode: "auto",
      graphEdgeLabelsAlwaysVisible: true,
    })
    setState({ graphEdgeStyle: "line" })
    await act(async () => {
      rerender(<GraphView />)
    })
    await waitFor(() => expect((sigma.getSettings() as { defaultEdgeType: string }).defaultEdgeType).toBe("clamped"))

    const graph = (await waitForGraph()) as {
      getNodeAttribute: (node: string, key: string) => unknown
      getEdgeAttribute: (edge: string, key: string) => unknown
    }
    expect(graph.getNodeAttribute("n1", "label")).toBe("Alpha")
    expect(graph.getNodeAttribute("n2", "label")).toBe("n2")
    expect(graph.getNodeAttribute("x:y:z", "label")).toBe("y:z")
    const settings = sigma.getSettings() as {
      defaultEdgeType: string
      nodeReducer: (node: string, attrs: Record<string, unknown>) => Record<string, unknown>
      edgeReducer: (edge: string, attrs: Record<string, unknown>) => Record<string, unknown>
    }
    expect(settings.defaultEdgeType).toBe("clamped")
    expect(graph.getEdgeAttribute("n1->n2", "label")).toBe("出场于")

    expect(settings.nodeReducer("n1", { size: 10, color: "#000000", label: "Alpha", insightHighlight: true })).toMatchObject({ size: 15, zIndex: 10, forceLabel: true })
    expect(settings.nodeReducer("n1", { size: 10, color: "#000000", label: "Alpha", hovering: true })).toMatchObject({ size: 14, zIndex: 10, forceLabel: true })
    expect(settings.nodeReducer("n1", { size: 10, color: "#000000", label: "Alpha", dragging: true })).toMatchObject({ size: 13.5, zIndex: 12, forceLabel: true })
    const dimmedNode = settings.nodeReducer("n1", { size: 10, label: "Alpha", dimmed: true })
    expect(dimmedNode.label).toBe("")
    expect(dimmedNode.size).toBe(6)
    expect(dimmedNode.color).toMatch(/^#|^rgba?\(/)

    const dimmedEdge = settings.edgeReducer("n1->n2", { size: 4, color: "#123456", dimmed: true })
    // 置灰边按常态边减半：细线基准下不得比正常关系更粗
    expect(dimmedEdge).toMatchObject({ size: 2 })
    expect(settings.edgeReducer("n1->n2", { size: 0.2, dimmed: true })).toMatchObject({ size: 0.1 })
    expect(settings.edgeReducer("n1->n2", { size: 1, highlighted: true, relation: "APPEARS_IN" })).toMatchObject({
      color: "#1e293b",
      size: 2,
      label: "出场于",
      forceLabel: true,
    })
    expect(settings.edgeReducer("n1->n2", { size: 2, highlighted: true, relation: "CUSTOM_REL" }).label).toBe("CUSTOM_REL")
    expect(settings.edgeReducer("left->right", { highlighted: true }).label).toBe("left ↔ right")
    expect(settings.edgeReducer("single", { highlighted: true }).label).toBeUndefined()
  })

  it("tracker 加载失败仍保留图谱，并覆盖拖拽后节点被替换的分支", async () => {
    mocks.buildWikiGraph.mockResolvedValue(BASIC_RESULT)
    mocks.loadForeshadowingTracker.mockRejectedValue(new Error("tracker unavailable"))
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT })
    render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())

    const graph = (await waitForGraph()) as {
      dropNode: (node: string) => void
      hasNode: (node: string) => boolean
    }
    fireSigmaEvent("downNode", {
      node: "n1",
      event: { original: new MouseEvent("mousedown", { button: 0 }) },
      preventSigmaDefault: vi.fn(),
    })
    graph.dropNode("n1")
    expect(graph.hasNode("n1")).toBe(false)
    sigma.refresh.mockClear()
    fireSigmaEvent("mousemovebody", { x: 10, y: 10 })
    expect(sigma.refresh).not.toHaveBeenCalled()
    fireSigmaEvent("mouseup", {})
    expect(sigma.container.style.cursor).toBe("default")
  })

  it("大图启用 ForceAtlas2 Barnes-Hut 优化", async () => {
    const nodes = Array.from({ length: 51 }, (_, index) => makeNode({
      id: `large-${index}`,
      label: `节点${index}`,
      type: "character",
      path: `/p/test/wiki/characters/${index}.md`,
      linkCount: index === 0 ? 2 : 1,
      community: index % 3,
    }))
    const edges = nodes.slice(1).map((node, index) => makeEdge({
      source: nodes[index].id,
      target: node.id,
      weight: 1,
      relation: "KNOWS",
    }))
    mocks.buildWikiGraph.mockResolvedValue({ nodes, edges, communities: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT, graphMode: "character" })
    render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    await waitFor(() => {
      expect(mocks.fa2.assign).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ settings: expect.objectContaining({ barnesHutOptimize: true }) }),
      )
    })
  })

  it("布局预设切换：紧凑中心触发强引力重排，宽松探索触发弱引力", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    const { unmount } = await renderLoadedGraph({ graphShowFilters: true })
    // 默认社区优先：首次布局走 community 参数（证据调优后的 plain FA2）
    await waitFor(() => {
      expect(mocks.fa2.assign).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ settings: expect.objectContaining({ gravity: 1, scalingRatio: 1.5, linLogMode: false }) }),
      )
    })
    mocks.fa2.assign.mockClear()
    fireEvent.click(screen.getByTestId("layout-preset-compact"))
    await waitFor(() => {
      expect(mocks.fa2.assign).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ settings: expect.objectContaining({ gravity: 1.2, strongGravityMode: true }) }),
      )
    })
    mocks.fa2.assign.mockClear()
    fireEvent.click(screen.getByTestId("layout-preset-explore"))
    await waitFor(() => {
      expect(mocks.fa2.assign).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ settings: expect.objectContaining({ gravity: 0.05, linLogMode: false }) }),
      )
    })
    unmount()
  })
})


describe("GraphView — 洞察面板（内部 state 不可达）", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("showInsights 恒为 false：面板不渲染，find/detect 仍被调用", async () => {
    mocks.findSurprisingConnections.mockReturnValue([
      { source: { id: "n1", label: "Alpha" }, target: { id: "n2", label: "Beta" }, reasons: ["跨社区"], key: "c1" },
    ])
    mocks.detectKnowledgeGaps.mockReturnValue([
      { type: "isolated-node", title: "孤立", description: "缺关联", nodeIds: ["n1"], suggestion: "补" },
    ])
    mocks.buildWikiGraph.mockResolvedValue(BASIC_RESULT)
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    expect(mocks.findSurprisingConnections).toHaveBeenCalled()
    expect(mocks.detectKnowledgeGaps).toHaveBeenCalled()
    expect(screen.queryByText("洞察")).toBeNull()
    unmount()
  })
})

describe("GraphView — 覆盖率补齐：可达分支", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  async function renderFixture(fixture: unknown, patch: Record<string, unknown> = {}) {
    mocks.buildWikiGraph.mockResolvedValue(fixture)
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT, ...patch })
    const utils = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    // R7 flaky 勘误（2026-09-24）：仅等 sigma-container 出现不能保证 nodes 已入图——
    // loadGraph 的 setNodes/setEdges 是异步提交，fireSigmaEvent 的 handler 闭包若仍是
    // [] 初始态则 contextNode 恒空、菜单永不渲染（确认为右键菜单类用例全量超时的真因）。
    // 此处等真数据入图（数据落定门，非时序重试）。
    await waitForGraph()
    return utils
  }

  async function openLinJinNode() {
    fireEvent.click(screen.getByText("重要角色 1"))
    await waitFor(() => {
      expect(screen.getByText(/林烬/)).toBeTruthy()
    })
    fireEvent.click(screen.getByText(/林烬/).closest("button")!)
    await waitFor(() => {
      expect(screen.getByText("编辑档案")).toBeTruthy()
    })
  }

  function currentTextarea(): HTMLTextAreaElement {
    return (() => { const t = screen.getAllByRole("textbox"); return t[t.length - 1] })() as HTMLTextAreaElement
  }

  it("auto 标签模式：minimal/focused 预设、关系兜底、缺失源点边、NaN 社区", async () => {
    const autoNodes = [
      makeNode({ id: "n1", label: "Alpha", type: "character", path: "/p/test/wiki/chapters/alpha.md", linkCount: 3, community: 0 }),
      makeNode({ id: "n2", label: "", type: "event", path: "/p/test/wiki/events/battle.md", linkCount: 1, community: Number.NaN }),
      makeNode({ id: "x:y:z", label: "伏笔Z", type: "foreshadowing", path: "/p/test/wiki/events/fs.md", linkCount: 2, community: 1 }),
    ]
    const edgeNoRelation = makeEdge({ source: "x:y:z", target: "n2", weight: 2 })
    delete (edgeNoRelation as Partial<GraphEdge>).relation
    const autoEdges = [
      makeEdge({ source: "n1", target: "n2", weight: 5, relation: "APPEARS_IN" }),
      edgeNoRelation,
      // source 不在图中 → hasNode(edge.source) 短路
      makeEdge({ source: "ghost-src", target: "n1", weight: 1, relation: "KNOWS" }),
      // target 不在图中
      makeEdge({ source: "n1", target: "ghost-t", weight: 1, relation: "KNOWS" }),
    ]
    const { rerender } = await renderFixture({ nodes: autoNodes, edges: autoEdges, communities: [] }, {
      graphMode: "storyline",
      graphLabelDisplayMode: "auto",
    })

    const graphApi = () => sigma.getGraph() as {
      getNodeAttribute: (node: string, key: string) => unknown
      getEdgeAttribute: (edge: string, key: string) => unknown
      hasNode: (node: string) => boolean
    }
    // 等本轮 fixture 入图（x:y:z 为本 fixture 独有节点，避免读到上一轮异步重建前的旧图）
    await waitFor(() => {
      expect(graphApi().hasNode("x:y:z")).toBe(true)
    })
    const graph = graphApi()
    // storyline 预设 labelVisibility=minimal → linkCount >= max(2, ceil(3*0.35))
    expect(graph.getNodeAttribute("n1", "label")).toBe("Alpha")
    expect(graph.getNodeAttribute("n2", "label")).toBe("")
    // relation 缺失 → 兜底 ""
    expect(graph.getEdgeAttribute("x:y:z->n2", "relation")).toBe("")
    const settings = sigma.getSettings() as {
      labelDensity: number
      labelRenderedSizeThreshold: number
    }
    // labelDisplayMode=auto → 0.4 / 6
    expect(settings.labelDensity).toBe(0.4)
    expect(settings.labelRenderedSizeThreshold).toBe(6)

    // 切到 overview 预设 labelVisibility=focused → 默认阈值 return
    setState({ graphMode: "overview" })
    await act(async () => {
      rerender(<GraphView />)
    })
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    // 等模式切换后的图重建完成再断言
    await waitFor(() => {
      const graph2 = sigma.getGraph() as {
        getNodeAttribute: (node: string, key: string) => unknown
      }
      expect(graph2.getNodeAttribute("n2", "label")).toBe("n2")
    })
    const graph2 = (await waitForGraph()) as {
      getNodeAttribute: (node: string, key: string) => unknown
    }
    expect(graph2.getNodeAttribute("n1", "label")).toBe("Alpha")
    expect(graph2.getNodeAttribute("n2", "label")).toBe("n2")
  })

  it("右键触摸事件走 clientPointFromEvent 触摸分支（含无触点兑底）", async () => {
    const { unmount } = await renderFixture({ nodes: BASIC_NODES, edges: BASIC_EDGES, communities: [] })
    fireSigmaEvent("rightClickNode", {
      node: "n1",
      event: { original: { touches: [], changedTouches: [{ clientX: 5, clientY: 9 }], preventDefault: vi.fn() } },
      preventSigmaDefault: vi.fn(),
    })
    await waitFor(() => {
      expect(screen.getByText("编辑真实档案页")).toBeTruthy()
    })
    expect(screen.getByText("Alpha")).toBeTruthy()
    // 无任何触点 → clientX 兑底 0
    fireSigmaEvent("rightClickNode", {
      node: "unknown-type-node",
      event: { original: { touches: [], changedTouches: [], preventDefault: vi.fn() } },
      preventSigmaDefault: vi.fn(),
    })
    await waitFor(() => {
      expect(screen.getByText("custom")).toBeTruthy()
    })
    unmount()
  })

  it("文档视图：全量过滤后 groups 为空（空态兜底）", async () => {
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [makeNode({ id: "ent:1", label: "实体X", type: "entity", path: "/p/test/wiki/entities/e1.md", linkCount: 0, community: 0 })],
      edges: [],
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT, graphDisplayMode: "document" })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("小说图谱文档")).toBeTruthy()
    })
    expect(screen.getByText("当前分类暂无待处理风险项。")).toBeTruthy()
    expect(screen.getByText("当前显示 0 / 0 个节点")).toBeTruthy()
    expect(screen.queryByText("编辑档案")).toBeNull()
    unmount()
  })

  it("文档视图：分组切换后隐藏角色类型 → 分组/类型筛选自动重置", async () => {
    const { unmount } = await renderDocumentView({ graphShowFilters: true })
    fireEvent.click(screen.getByText("重要角色 1"))
    await waitFor(() => {
      expect(screen.getByText(/林烬/)).toBeTruthy()
    })
    // 在「重要角色」分组内选择类型 character
    fireEvent.change(screen.getByDisplayValue("全部类型"), { target: { value: "character" } })
    await waitFor(() => {
      expect(screen.getByText("当前显示 1 / 1 个节点")).toBeTruthy()
    })
    // 过滤器面板隐藏 character → 重要角色分组消失 → activeGroupTitle / 类型筛选重置
    const charCheckbox = screen.getAllByRole("checkbox").find((cb) =>
      cb.closest("label")?.textContent?.includes("人物"),
    )!
    fireEvent.click(charCheckbox)
    await waitFor(() => {
      expect(screen.queryByText(/林烬/)).toBeNull()
    })
    expect(screen.getByText(/剧情事件 5/)).toBeTruthy()
    expect(screen.getByDisplayValue("全部类型")).toBeTruthy()
    expect(screen.getAllByText("未揭露秘密").length).toBeGreaterThan(0)
    unmount()
  })

  it("文档视图：隐藏伏笔类型 → 状态筛选自动重置", async () => {
    const { unmount } = await renderDocumentView({ graphShowFilters: true })
    fireEvent.change(screen.getByDisplayValue("全部状态"), { target: { value: "未回收" } })
    await waitFor(() => {
      expect(screen.getByText(/伏笔A/)).toBeTruthy()
    })
    const foCheckbox = screen.getAllByRole("checkbox").find((cb) =>
      cb.closest("label")?.textContent?.includes("伏笔"),
    )!
    fireEvent.click(foCheckbox)
    await waitFor(() => {
      expect(screen.queryByText(/伏笔A/)).toBeNull()
    })
    expect(screen.getByDisplayValue("全部状态")).toBeTruthy()
    unmount()
  })

  it("文档视图：数据重载后渲染新分组与空 path 展示兜底", async () => {
    const { rerender } = await renderDocumentView()
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [makeNode({ id: "ch:np", label: "无名角色", type: "character", path: "", linkCount: 1, community: 0 })],
      edges: [],
      communities: [],
    })
    setState({ dataVersion: 42 })
    await act(async () => {
      rerender(<GraphView />)
    })
    await waitFor(() => {
      expect(screen.getByText(/无名角色/)).toBeTruthy()
    })
    // 空 path → 技术信息 来源路径：暂无
    fireEvent.click(screen.getByText(/无名角色/).closest("button")!)
    await waitFor(() => {
      expect(screen.getByText("编辑档案")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("技术信息"))
    expect(screen.getByText(/来源路径：暂无/)).toBeTruthy()
  })

  it("文档视图：节点展开后再次点击折叠（toggle 删除分支）", async () => {
    const { unmount } = await renderDocumentView()
    fireEvent.click(screen.getByText("重要角色 1"))
    await waitFor(() => {
      expect(screen.getByText(/林烬/)).toBeTruthy()
    })
    const header = screen.getByText(/林烬/).closest("button")!
    fireEvent.click(header)
    await waitFor(() => {
      expect(screen.getByText("编辑档案")).toBeTruthy()
    })
    fireEvent.click(header)
    await waitFor(() => {
      expect(screen.queryByText("编辑档案")).toBeNull()
    })
    unmount()
  })

  it("文档视图：点击统计卡应用快捷筛选，再点清除筛选", async () => {
    const { unmount } = await renderDocumentView()
    const statCard = screen.getAllByText("未揭露秘密")[0]
    fireEvent.click(statCard)
    await waitFor(() => {
      expect(screen.getByText("清除筛选")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("清除筛选"))
    await waitFor(() => {
      expect(screen.queryByText("清除筛选")).toBeNull()
    })
    expect(screen.getAllByText("未揭露秘密").length).toBeGreaterThan(0)
    unmount()
  })

  it("文档视图：保存失败（非 Error）显示 i18n 兜底文案", async () => {
    mocks.fileExists.mockResolvedValue(true)
    mocks.readFile.mockResolvedValue("# Alpha\n\n正文")
    mocks.writeFileAtomic.mockRejectedValue("oops-string")
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "/p/test/wiki/characters/Alpha.md",
      pageId: "alpha",
      title: "Alpha",
      content: "# Alpha\n\n正文",
    })
    const { unmount } = await renderDocumentView()
    await openLinJinNode()
    fireEvent.click(screen.getByText("编辑档案"))
    await waitFor(() => expect(currentTextarea()).toBeTruthy())
    fireEvent.click(screen.getByText("保存档案"))
    await waitFor(() => {
      expect(screen.getByText("保存节点档案页失败：oops-string")).toBeTruthy()
    })
    unmount()
  })

  // R4 共识（deepseek+glm，high）: 旧行为（读取失败回退模板内容）会把「模板正文」当成真实
  // 档案页内容进入编辑，而保存目标是 /p/test/wiki/characters/Alpha.md ⇒ 保存即覆盖真实档案页。
  // 旧测试把该缺陷写成了预期（断言 textarea 出现模板正文）——评审债，已反转：
  // 现在断言「不进入编辑态 + 错误上屏」，阻断覆盖路径。
  it("文档视图：档案页读取失败不得用模板内容进入编辑（防覆盖真实档案页）", async () => {
    mocks.fileExists.mockResolvedValue(true)
    mocks.readFile.mockRejectedValue(new Error("read failed"))
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "/p/test/wiki/characters/Alpha.md",
      pageId: "alpha",
      title: "Alpha",
      content: "# Alpha\n\n模板正文",
    })
    const { unmount } = await renderDocumentView()
    await openLinJinNode()
    fireEvent.click(screen.getByText("编辑档案"))
    // 先把异步 handler（fileExists → readFile）彻底放干净，否则断言会在编辑器挂载前 vacuously 通过。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    // 不得把模板正文带进任何可编辑控件（否则保存到真实档案页路径即覆盖）
    const boxes = screen.queryAllByRole("textbox") as HTMLTextAreaElement[]
    expect(boxes.some((el) => String(el.value).includes("模板正文"))).toBe(false)
    expect(screen.getByText(/read failed/)).toBeTruthy()
    unmount()
  })

  // R7 flaky 归因勘误（2026-09-24，根因链已证伪旧注记）：旧注记称「跨测试遗留真实
  // 定时器在长窗口内重建/清空图」——全文件 grep 证伪：本文件唯一真实 setTimeout 是
  // useGraphLayoutWorker 的 8s 布局超时回退（仍 resolve 布局，不重建/清空图）；
  // graph-view.tsx 另有 2 处真实 timer（面板 resize 100ms/50ms）与用例无因果；
  // MutationObserver 仅响应 data-panel-resizing（resetBaseline/afterEach 恒清空）。
  // 真实失效链（2026-09-24 全量 60.1s 超时 DOM 实证）：全量并发下 CPU 饥饿 →
  // buildWikiGraph promise resolve 回调排队延迟 → setNodes/setEdges 迟迟不提交 →
  // renderLoadedGraph 仅等 sigma-container 出现即返回 → fireSigmaEvent 时 handler
  // 闭包的 nodes 仍是 [] 初始态 → handleNodeContextMenu 的 nodes.find 恒空 →
  // nodeMenu 恒 null → 菜单永不渲染（DOM=空态，而非被清空）。
  // 确定性修法（断言零放宽）：fire 事件前 waitForGraph() 等 nodes 入图（真数据
  // 落定，非时序重试）；菜单出现仍用默认超时。CI 等价覆盖保持：①菜单→handler
  // 接线由两正路径用例 CI 确定性覆盖；②写失败→console.error 由
  // use-graph-node-editing.spec.ts:209 hook 级权威覆盖。
  it("节点菜单：档案页写入失败记录 console.error", async () => {
    // 降噪：console.error spy 前置——超时抛错时 restore 逻辑在 finally 仍可达，
    // 且 TestingLibraryElementError 级诊断不再被 error 输出淹没。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    mocks.fileExists.mockResolvedValue(false)
    mocks.writeFileAtomic.mockRejectedValue(new Error("disk full"))
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "/p/test/wiki/characters/Alpha.md",
      pageId: "alpha",
      title: "Alpha",
      content: "# 模板",
    })
    const { unmount } = await renderLoadedGraph()
    try {
      // 数据落定门已在 renderLoadedGraph 内统一设置，此处直接 fire。
      fireSigmaEvent("rightClickNode", {
        node: "n1",
        event: { original: new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }) },
        preventSigmaDefault: vi.fn(),
      })
      // 不放宽断言本身——菜单项文案/点击/errorSpy 三断言原样保留。
      await waitFor(() => expect(screen.getByText("编辑真实档案页")).toBeTruthy())
      fireEvent.click(screen.getByText("编辑真实档案页"))
      await waitFor(() => {
        expect(errorSpy).toHaveBeenCalled()
      })
    } finally {
      // waitFor 超时抛错时也必须还原 console.error，避免污染同文件后续用例
      errorSpy.mockRestore()
      unmount()
    }
  })

  it("节点菜单：裸文件名路径跳过 createDirectory", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    mocks.fileExists.mockResolvedValue(false)
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "alpha.md",
      pageId: "alpha",
      title: "Alpha",
      content: "# 模板",
    })
    const { unmount } = await renderLoadedGraph()
    fireSigmaEvent("rightClickNode", {
      node: "n1",
      event: { original: new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }) },
      preventSigmaDefault: vi.fn(),
    })
    await waitFor(() => expect(screen.getByText("编辑真实档案页")).toBeTruthy())
    fireEvent.click(screen.getByText("编辑真实档案页"))
    await waitFor(() => {
      expect(mocks.writeFileAtomic).toHaveBeenCalledWith("alpha.md", "# 模板")
    })
    expect(mocks.createDirectory).not.toHaveBeenCalled()
    expect(mocks.state.bumpDataVersion).toHaveBeenCalled()
    unmount()
  })

  it("文档编辑保存：裸文件名路径跳过 createDirectory", async () => {
    mocks.fileExists.mockResolvedValue(false)
    mocks.buildEditableGraphNodePage.mockReturnValue({
      path: "alpha.md",
      pageId: "alpha",
      title: "Alpha",
      content: "# Alpha\n\n模板",
    })
    const { unmount } = await renderDocumentView()
    await openLinJinNode()
    fireEvent.click(screen.getByText("编辑档案"))
    await waitFor(() => expect(currentTextarea()).toBeTruthy())
    fireEvent.change(currentTextarea(), { target: { value: "# Alpha\n\n新内容" } })
    fireEvent.click(screen.getByText("保存档案"))
    await waitFor(() => {
      expect(mocks.writeFileAtomic).toHaveBeenCalledWith("alpha.md", "# Alpha\n\n新内容")
    })
    expect(mocks.createDirectory).not.toHaveBeenCalled()
    unmount()
  })

  it("节点菜单：关系超过 8 条显示 +N；无边节点不渲染关系区", async () => {
    const hubTargets = Array.from({ length: 10 }, (_, i) => makeNode({
      id: `t${i}`,
      label: `目标${i}`,
      type: "event",
      path: `/p/test/wiki/events/t${i}.md`,
      linkCount: 1,
      community: 0,
    }))
    const hub = makeNode({ id: "hub:1", label: "枢纽", type: "character", path: "/p/test/wiki/chapters/hub.md", linkCount: 10, community: 0 })
    const iso = makeNode({ id: "iso:1", label: "孤立点", type: "custom-type", path: "/p/test/wiki/other.md", linkCount: 0, community: 2 })
    const edges = hubTargets.map((target) => makeEdge({ source: hub.id, target: target.id, weight: 2, relation: "APPEARS_IN" }))
    const { unmount } = await renderFixture({ nodes: [hub, iso, ...hubTargets], edges, communities: [] })
    fireSigmaEvent("rightClickNode", {
      node: "hub:1",
      event: { original: new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }) },
      preventSigmaDefault: vi.fn(),
    })
    await waitFor(() => {
      expect(screen.getByText("+2")).toBeTruthy()
    })
    // 孤立点无任何关系 → 关系区返回 null
    fireSigmaEvent("rightClickNode", {
      node: "iso:1",
      event: { original: new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }) },
      preventSigmaDefault: vi.fn(),
    })
    await waitFor(() => {
      expect(screen.getByText("孤立点")).toBeTruthy()
    })
    expect(screen.queryByText("关系")).toBeNull()
    unmount()
  })

  it("过滤器：节点类型勾选再次点击恢复显示；容器 contextmenu 事件", async () => {
    const { unmount } = await renderLoadedGraph({ graphShowFilters: true })
    const checkboxes = screen.getAllByRole("checkbox")
    const charCheckbox = checkboxes.find((cb) =>
      cb.closest("label")?.textContent?.includes("人物"),
    )!
    fireEvent.click(charCheckbox)
    await waitFor(() => {
      expect(screen.getByText("已隐藏")).toBeTruthy()
    })
    // 再次点击 → delete 分支恢复显示
    fireEvent.click(charCheckbox)
    await waitFor(() => {
      expect(screen.queryByText("已隐藏")).toBeNull()
    })
    // 容器 DOM contextmenu 事件
    const container = screen.getByTestId("sigma-container").parentElement!
    fireEvent.contextMenu(container)
    unmount()
  })

  it("隐藏节点后重载：隐藏清单显示原始 id", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    const { rerender } = await renderLoadedGraph({ graphShowFilters: true })
    fireSigmaEvent("rightClickNode", {
      node: "n1",
      event: { original: new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }) },
      preventSigmaDefault: vi.fn(),
    })
    await waitFor(() => expect(screen.getByText("隐藏此节点")).toBeTruthy())
    fireEvent.click(screen.getByText("隐藏此节点"))
    await waitFor(() => expect(screen.getByText("已隐藏节点")).toBeTruthy())

    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        makeNode({ id: "c1", label: "角色一", type: "character", path: "/p/test/wiki/chapters/c1.md", linkCount: 1, community: 0 }),
      ],
      edges: [],
      communities: [],
    })
    setState({ dataVersion: 7 })
    await act(async () => {
      rerender(<GraphView />)
    })
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    // n1 已不在新数据中 → 隐藏清单回退原始 id
    expect(screen.getByText("n1")).toBeTruthy()
  })

  it("图例：类型双击再次点击恢复显示（delete 分支）", async () => {
    const { unmount } = await renderLoadedGraph()
    const legendItem = screen.getByText("人物")
    fireEvent.doubleClick(legendItem)
    await waitFor(() => {
      expect(screen.getByText("已隐藏")).toBeTruthy()
    })
    fireEvent.doubleClick(legendItem)
    await waitFor(() => {
      expect(screen.queryByText("已隐藏")).toBeNull()
    })
    unmount()
  })

  it("图例：非小说模式基础类型渲染 + hover + 双击切换", async () => {
    const entNode = makeNode({ id: "ent:1", label: "实体X", type: "entity", path: "/p/test/wiki/entities/e1.md", linkCount: 0, community: 0 })
    mocks.buildWikiGraph.mockResolvedValue({ nodes: [entNode], edges: [], communities: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    setState({ project: PROJECT, novelMode: false, graphColorMode: "type" })
    const { unmount } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    const item = screen.getByText("实体")
    const labelSpan = within(item).getByText("实体")
    fireEvent.mouseEnter(item)
    expect(labelSpan.className).toContain("text-foreground")
    fireEvent.mouseLeave(item)
    expect(labelSpan.className).toContain("text-muted-foreground")
    // 双击隐藏 → 徽标出现；再双击恢复
    fireEvent.doubleClick(item)
    await waitFor(() => {
      expect(screen.getByText("已隐藏")).toBeTruthy()
    })
    fireEvent.doubleClick(item)
    await waitFor(() => {
      expect(screen.queryByText("已隐藏")).toBeNull()
    })
    unmount()
  })

  it("project 变化重渲染：dataVersion 未变不重复构建", async () => {
    const { rerender } = await renderLoadedGraph()
    expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(1)
    setState({ project: { id: "p2", name: "Two", path: "/p/two" } })
    await act(async () => {
      rerender(<GraphView />)
    })
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(1)
  })

  it("节点 reducer：无 size 时回退视觉基线", async () => {
    const { unmount } = await renderLoadedGraph()
    const settings = sigma.getSettings() as {
      nodeReducer: (node: string, attrs: Record<string, unknown>) => Record<string, unknown>
    }
    expect(settings.nodeReducer("n1", { insightHighlight: true }).size).toBeGreaterThan(0)
    expect(settings.nodeReducer("n1", { hovering: true }).size).toBeGreaterThan(0)
    expect(settings.nodeReducer("n1", { dragging: true }).size).toBeGreaterThan(0)
    const dimmed = settings.nodeReducer("n1", { dimmed: true })
    expect(dimmed.size).toBeGreaterThan(0)
    expect(dimmed.label).toBe("")
    unmount()
  })

  it("伏笔 tracker：空名称条目跳过建图", async () => {
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        makeNode({ id: "fo:a", label: "伏笔A", type: "foreshadowing", path: "/p/test/wiki/events/foa.md", linkCount: 1, community: 0 }),
        makeNode({ id: "ch:1", label: "第一章", type: "chapter", path: "/p/test/wiki/chapters/1.md", linkCount: 1, community: 0 }),
      ],
      edges: [makeEdge({ source: "fo:a", target: "ch:1", weight: 1, relation: "ADVANCES_FORESHADOWING" })],
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({
      items: [
        { name: "", status: "planted" },
        { name: "伏笔A", status: "resolved" },
      ],
      lastUpdated: "",
    })
    setState({ project: PROJECT, graphMode: "foreshadowing" })
    const { unmount } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    const graph = (await waitForGraph()) as { getNodeAttribute: (node: string, key: string) => unknown }
    expect(graph.getNodeAttribute("fo:a", "color")).toBe("#22c55e")
    unmount()
  })
})

describe("GraphView — 覆盖率终局：可达边界", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("文档视图: project.path 为空 → 导出风险报告守卫早退（不写文件）", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    await renderDocumentView()
    // getState() 直接读取 store — 改变 path 后按钮仍可点击，守卫应拦截
    setState({ project: { id: "p1", name: "Test", path: "" } })
    fireEvent.click(screen.getByText("导出报告"))
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("节点右键菜单: 容器 getBoundingClientRect 缺失 → 使用原始坐标兜底", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    await renderLoadedGraph()
    const containerEl = document.querySelector('[data-testid="sigma-container"]')?.parentElement as HTMLElement | null
    expect(containerEl).not.toBeNull()
    const original = containerEl!.getBoundingClientRect.bind(containerEl!)
    containerEl!.getBoundingClientRect = (() => null) as never
    try {
      const preventSigmaDefault = vi.fn()
      const mouseEvent = new MouseEvent("contextmenu", { clientX: 100, clientY: 120 })
      fireSigmaEvent("rightClickNode", {
        node: "n1",
        event: { original: mouseEvent },
        preventSigmaDefault,
      })
      await waitFor(() => expect(screen.getByText("编辑真实档案页")).toBeTruthy())
      // rect 为空 → x/y 保持原始 client 坐标（无 left/top 修正）
      const menu = document.querySelector(".absolute.z-20.w-56") as HTMLElement | null
      expect(menu).not.toBeNull()
      expect(menu?.style.left).toBe("100px")
      expect(menu?.style.top).toBe("120px")
    } finally {
      containerEl!.getBoundingClientRect = original
    }
  })

  it("过滤器面板: hideStructural/hideIsolated 复选框 onChange（disabled 元素经 fireEvent 派发仍可达）", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    const { unmount } = await renderLoadedGraph({ graphShowFilters: true })
    const checkboxes = screen.getAllByRole("checkbox")
    const structural = checkboxes.find((cb) => cb.closest("label")?.textContent?.includes("隐藏索引/概述/日志"))
    const isolated = checkboxes.find((cb) => cb.closest("label")?.textContent?.includes("隐藏孤立节点"))
    expect(structural).toBeTruthy()
    expect(isolated).toBeTruthy()
    expect((structural as HTMLInputElement).disabled).toBe(true)
    // fireEvent 直接派发 click 事件（绕过浏览器 disabled 拦截），触发 React onChange 处理器
    fireEvent.click(structural as HTMLInputElement)
    fireEvent.click(isolated as HTMLInputElement)
    unmount()
  })
})

describe("GraphView — LOD 边标签与焦点邻域", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  /** 全图态可测 LOD：节点数 ≤120（不自动聚焦）但边数可超阈值 */
  function denseGraph(nodeCount: number, edgeCount: number) {
    const nodes: GraphNode[] = Array.from({ length: nodeCount }, (_, i) =>
      makeNode({
        id: `d${i}`,
        label: `节点${i}`,
        type: "character",
        path: `/p/test/wiki/characters/${i}.md`,
        linkCount: 2,
        community: i % 3,
      }),
    )
    const edges: GraphEdge[] = []
    for (let i = 0; i < nodeCount && edges.length < edgeCount; i++) {
      for (let j = i + 1; j < nodeCount && edges.length < edgeCount; j++) {
        edges.push(makeEdge({ source: `d${i}`, target: `d${j}`, weight: 3, relation: "KNOWS" }))
      }
    }
    return { nodes, edges, communities: [] as CommunityInfo[] }
  }

  function renderEdgeLabelsSetting(): boolean {
    return (sigma.getSettings() as { renderEdgeLabels: boolean }).renderEdgeLabels
  }

  async function renderDenseGraph(patch: Record<string, unknown> = {}) {
    mocks.buildWikiGraph.mockResolvedValue(denseGraph(60, 160))
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT, ...patch })
    const utils = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    await waitForGraph()
    return utils
  }

  it("小说模式小图默认全图且边标签关闭（降噪）", async () => {
    const { unmount } = await renderLoadedGraph({ novelMode: true })
    // 小图（<120 节点且章节 <10）保持全图：无焦点胶囊；边标签默认关闭。
    expect(renderEdgeLabelsSetting()).toBe(false)
    expect(screen.queryByText("1跳")).toBeNull()
    unmount()
  })

  it("长连载（章节>=10）自动进入 Ego 焦点", async () => {
    const longNodes = Array.from({ length: 12 }, (_, i) =>
      makeNode({ id: `ch:${i + 1}`, label: `第${i + 1}章`, type: "chapter", path: `/p/test/wiki/chapters/${i + 1}.md`, linkCount: 2, community: 0 }),
    )
    mocks.buildWikiGraph.mockResolvedValue({ nodes: longNodes, edges: [], communities: [] as CommunityInfo[] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT, novelMode: true })
    const { unmount } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    await waitForGraph()
    expect(screen.getByText("1跳")).toBeTruthy()
    unmount()
  })

  it("显式开启边标签时才渲染（opt-in）", async () => {
    const { unmount } = await renderLoadedGraph({ novelMode: true, graphEdgeLabelsAlwaysVisible: true })
    expect(renderEdgeLabelsSetting()).toBe(true)
    unmount()
  })

  it("非小说模式大全图（边数超阈值）关闭边标签并提供聚焦入口", async () => {
    const { unmount } = await renderDenseGraph({ novelMode: false })
    await waitFor(() => expect(renderEdgeLabelsSetting()).toBe(false))
    expect(screen.getByText("聚焦模式")).toBeTruthy()
    unmount()
  })

  it("焦点模式下边标签仍默认关闭（Hover 高亮才显示关系名）", async () => {
    const { unmount } = await renderDenseGraph({ novelMode: false })
    await waitFor(() => expect(renderEdgeLabelsSetting()).toBe(false))
    fireEvent.click(screen.getByText("聚焦模式"))
    await waitFor(() => expect(renderEdgeLabelsSetting()).toBe(false))
    // 焦点胶囊展示 1/2 跳切换
    expect(screen.getByText("1跳")).toBeTruthy()
    expect(screen.getByText("2跳")).toBeTruthy()
    unmount()
  })

  it("章节时间轴：滑块存在且过滤超前章节", async () => {
    const { parseChapterNumber } = await import("./graph-view")
    expect(parseChapterNumber({ label: "第12章 起点", path: "/p/test/wiki/chapters/12.md" })).toBe(12)
    expect(parseChapterNumber({ label: "ch3", path: "/p/test/wiki/chapters/ch3.md" })).toBe(3)
    expect(parseChapterNumber({ label: "Alpha", path: "/p/test/wiki/characters/a.md" })).toBeNull()
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        makeNode({ id: "ch:1", label: "第1章", type: "chapter", path: "/p/test/wiki/chapters/1.md", linkCount: 2, community: 0 }),
        makeNode({ id: "ch:5", label: "第5章", type: "chapter", path: "/p/test/wiki/chapters/5.md", linkCount: 2, community: 0 }),
        makeNode({ id: "n1", label: "主角", type: "character", path: "/p/test/wiki/characters/a.md", linkCount: 2, community: 0 }),
      ],
      edges: [
        makeEdge({ source: "n1", target: "ch:1", weight: 5 }),
        makeEdge({ source: "n1", target: "ch:5", weight: 5 }),
      ],
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT, novelMode: true })
    const { unmount } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId("graph-chapter-timeline")).toBeTruthy())
    const slider = screen.getByTestId("graph-chapter-timeline-slider") as HTMLInputElement
    expect(slider.max).toBe("5")
    fireEvent.change(slider, { target: { value: "1" } })
    await waitFor(() => expect(screen.getByTestId("graph-chapter-timeline-reset")).toBeTruthy())
    unmount()
  })
})

describe("GraphView — 第8块：孤立高亮与社区图例", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("孤立开关高亮 linkCount<=1 节点，再点清除", async () => {
    const { unmount } = await renderLoadedGraph()
    const toggle = screen.getByTestId("graph-orphan-filter-toggle")
    expect(toggle.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(toggle)
    // 注：GraphLoader 可能在布局完成后重建图实例（insights 高亮同机制），
    // 断言一律读 live 图，不持有 stale 引用。
    const liveGraph = () =>
      sigma.getGraph() as {
        getNodeAttribute: (node: string, key: string) => unknown
      }
    await waitFor(() => {
      // n2 linkCount=1 → 高亮；n1 linkCount=3 → 被 dim
      expect(liveGraph().getNodeAttribute("n2", "insightHighlight")).toBe(true)
    })
    expect(liveGraph().getNodeAttribute("n1", "dimmed")).toBe(true)
    expect(toggle.getAttribute("aria-pressed")).toBe("true")
    expect(toggle.textContent).toContain("1")
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(liveGraph().getNodeAttribute("n2", "insightHighlight") ?? null).toBeNull()
    })
    unmount()
  })

  it("社区图例点击聚焦对应簇，再点取消", async () => {
    const { unmount } = await renderLoadedGraph({ graphColorMode: "community" })
    const legend = screen.getByTestId("graph-community-legend")
    expect(legend.textContent).toContain("Alpha")
    const clusterBtn = within(legend).getByTitle("点击聚焦该社区")
    fireEvent.click(clusterBtn)
    const liveGraph = () =>
      sigma.getGraph() as {
        getNodeAttribute: (node: string, key: string) => unknown
      }
    await waitFor(() => {
      // 社区 0 在展示层仅 n1 → 高亮 n1，其余 dim
      expect(liveGraph().getNodeAttribute("n1", "insightHighlight")).toBe(true)
    })
    expect(liveGraph().getNodeAttribute("n2", "dimmed")).toBe(true)
    fireEvent.click(clusterBtn)
    await waitFor(() => {
      expect(liveGraph().getNodeAttribute("n1", "insightHighlight") ?? null).toBeNull()
    })
    unmount()
  })

  it("文档模式孤立按钮带统一 testid", async () => {
    const { unmount } = await renderDocumentView()
    expect(screen.getByTestId("graph-orphan-filter-toggle")).toBeTruthy()
    unmount()
  })
})

describe("GraphView — T2 repair：dashboard 维度开关驱动画布", () => {
  const DASH_KEY = "niko.statusDashboard.hiddenTypes.v1"
  const DASH_EVENT = "niko:dashboard-filters-changed"

  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    localStorage.clear()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  function lastStats(): { filteredNodeCount: number; nodeCount: number } {
    const calls = (mocks.state.setGraphStats as unknown as ReturnType<typeof vi.fn>).mock.calls
    return calls[calls.length - 1]?.[0] as { filteredNodeCount: number; nodeCount: number }
  }

  it("预设 dashboard 私有键 character → 画布过滤掉 character（只写 hiddenTypes）", async () => {
    localStorage.setItem(DASH_KEY, JSON.stringify(["character"]))
    const { unmount } = await renderLoadedGraph()
    await waitFor(() => {
      expect(lastStats().nodeCount).toBe(4)
      expect(lastStats().filteredNodeCount).toBe(2)
    })
    unmount()
  })

  it("同 tab CustomEvent 即时同步：event 隐藏后画布 3→2", async () => {
    const { unmount } = await renderLoadedGraph()
    await waitFor(() => {
      expect(lastStats().filteredNodeCount).toBe(3)
    })
    localStorage.setItem(DASH_KEY, JSON.stringify(["event"]))
    window.dispatchEvent(new CustomEvent(DASH_EVENT))
    await waitFor(() => {
      expect(lastStats().filteredNodeCount).toBe(2)
    })
    unmount()
  })

  it("mode preset 保持权威：allowedNodeTypes 仍过滤 custom-type（与 dashboard 隐藏正交）", async () => {
    localStorage.setItem(DASH_KEY, JSON.stringify([]))
    const { unmount } = await renderLoadedGraph()
    await waitFor(() => {
      // custom-type 被 overview preset 的 allowedNodeTypes 过滤，与 dashboard 空集正交
      expect(lastStats().nodeCount).toBe(4)
      expect(lastStats().filteredNodeCount).toBe(3)
    })
    unmount()
  })
})

const ORIG_PROMPT = window.prompt

function resetOpenMocks(): void {
  mocks.openMocks.openProject.mockReset()
  mocks.openMocks.claimProjectOwnership.mockReset()
  mocks.openMocks.hydrateProjectOnOpen.mockReset()
  mocks.openMocks.toastError.mockReset()
  mocks.openMocks.toastSuccess.mockReset()
  mocks.openMocks.toastInfo.mockReset()
}

describe("GraphView — W3 覆盖补齐：纯函数与空态入口", () => {
  beforeEach(() => {
    resetBaseline()
    resetOpenMocks()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
    window.prompt = ORIG_PROMPT
    resetConfirmDialogForTests()
  })

  it("parseChapterNumber：文件名数字兜底分支", async () => {
    const { parseChapterNumber } = await import("./graph-view")
    // 第N章 / ch 前缀已由存量用例覆盖；此处覆盖文件名数字与空路径兜底
    expect(parseChapterNumber({ label: "笔记", path: "/notes/012-xxx.md" })).toBe(12)
    expect(parseChapterNumber({ label: "笔记", path: "009_xxx.md" })).toBe(9)
    expect(parseChapterNumber({ label: "Alpha", path: "/p/test/wiki/characters/a.md" })).toBeNull()
  })

  it("无项目时点打开项目：prompt 返回空直接返回", async () => {
    window.prompt = (() => null) as typeof window.prompt
    setState({ project: null })
    render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("打开项目")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("打开项目"))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200))
    })
    // !path 早退：不触达 openProject
    expect(mocks.openMocks.openProject).not.toHaveBeenCalled()
    expect(mocks.openMocks.toastError).not.toHaveBeenCalled()
  })

  it("无项目时点打开项目：正常打开并注水", async () => {
    window.prompt = (() => "/fake") as unknown as typeof window.prompt
    const proj = { id: "p9", name: "T", path: "/fake" }
    mocks.openMocks.openProject.mockResolvedValue(proj)
    mocks.openMocks.claimProjectOwnership.mockResolvedValue({ ok: true, conflict: false, tookOver: false })
    mocks.openMocks.hydrateProjectOnOpen.mockResolvedValue(undefined)
    setState({ project: null })
    render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("打开项目")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("打开项目"))
    await waitFor(() => {
      expect(mocks.openMocks.openProject).toHaveBeenCalledWith("/fake")
    })
    await waitFor(() => {
      expect(mocks.openMocks.claimProjectOwnership).toHaveBeenCalledWith("/fake")
    })
    await waitFor(() => {
      expect(mocks.openMocks.hydrateProjectOnOpen).toHaveBeenCalledWith(proj)
    })
    expect(mocks.openMocks.toastError).not.toHaveBeenCalled()
  })

  it("打开项目遇占用：确认后继续打开", async () => {
    window.prompt = (() => "/fake") as unknown as typeof window.prompt
    setConfirmDialogHandler(() => true)
    const proj = { id: "p9", name: "T", path: "/fake" }
    mocks.openMocks.openProject.mockResolvedValue(proj)
    mocks.openMocks.claimProjectOwnership.mockResolvedValue({
      ok: false,
      conflict: true,
      tookOver: false,
      occupant: { schema: "project-owner/1.0", app: "引擎B", instance: "i1", startedAt: Date.now() },
    })
    mocks.openMocks.hydrateProjectOnOpen.mockResolvedValue(undefined)
    setState({ project: null })
    render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("打开项目")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("打开项目"))
    await waitFor(() => {
      expect(mocks.openMocks.hydrateProjectOnOpen).toHaveBeenCalledWith(proj)
    })
  })

  it("打开项目遇占用：取消则不打开", async () => {
    window.prompt = (() => "/fake") as unknown as typeof window.prompt
    setConfirmDialogHandler(() => false)
    mocks.openMocks.openProject.mockResolvedValue({ id: "p9", name: "T", path: "/fake" })
    mocks.openMocks.claimProjectOwnership.mockResolvedValue({
      ok: false,
      conflict: true,
      tookOver: false,
      occupant: { schema: "project-owner/1.0", app: "引擎B", instance: "i1", startedAt: Date.now() },
    })
    setState({ project: null })
    render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("打开项目")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("打开项目"))
    await waitFor(() => {
      expect(mocks.openMocks.claimProjectOwnership).toHaveBeenCalled()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200))
    })
    expect(mocks.openMocks.hydrateProjectOnOpen).not.toHaveBeenCalled()
  })

  it("打开项目失败走 toast 错误", async () => {
    window.prompt = (() => "/fake") as unknown as typeof window.prompt
    mocks.openMocks.openProject.mockRejectedValue(new Error("denied"))
    setState({ project: null })
    render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("打开项目")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("打开项目"))
    await waitFor(() => {
      expect(mocks.openMocks.toastError).toHaveBeenCalledWith(expect.stringContaining("打开项目失败"))
    })
  })
})

describe("GraphView — W3 覆盖补齐：并发与取消守卫", () => {
  let errSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resetBaseline()
    resetOpenMocks()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    errSpy.mockRestore()
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
    window.prompt = ORIG_PROMPT
    resetConfirmDialogForTests()
  })

  it("伏笔 tracker 延迟成功在卸载后不再写入", async () => {
    let resolveTracker!: (v: unknown) => void
    mocks.buildWikiGraph.mockResolvedValue(BASIC_RESULT)
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    mocks.loadForeshadowingTracker.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTracker = resolve
        }),
    )
    setState({ project: PROJECT })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    unmount()
    await act(async () => {
      resolveTracker({ items: [], lastUpdated: "" })
    })
    expect(errSpy).not.toHaveBeenCalled()
  })

  it("伏笔 tracker 延迟失败在卸载后不记录错误", async () => {
    let rejectTracker!: (e: unknown) => void
    mocks.buildWikiGraph.mockResolvedValue(BASIC_RESULT)
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    mocks.loadForeshadowingTracker.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectTracker = reject
        }),
    )
    setState({ project: PROJECT })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    unmount()
    await act(async () => {
      rejectTracker(new Error("tracker down"))
    })
    // 取消守卫早退：console.error 不应被调用
    expect(errSpy).not.toHaveBeenCalledWith("[Graph] foreshadowing tracker load failed:", expect.anything())
  })

  it("主题 system 走 isSystemDark 分支", async () => {
    const { rerender } = await renderLoadedGraph()
    const mm = window.matchMedia as unknown as ReturnType<typeof vi.fn>
    mm.mockClear()
    setState({ theme: "system" })
    await act(async () => {
      rerender(<GraphView />)
    })
    await waitFor(() => {
      expect(mm).toHaveBeenCalledWith("(prefers-color-scheme: dark)")
    })
  })
})

describe("GraphView — W5 覆盖补齐：剩余可达分支", () => {
  const DASH_KEY = "niko.statusDashboard.hiddenTypes.v1"

  function lastStats(): { filteredNodeCount: number; nodeCount: number } {
    const calls = (mocks.state.setGraphStats as unknown as ReturnType<typeof vi.fn>).mock.calls
    return calls[calls.length - 1]?.[0] as { filteredNodeCount: number; nodeCount: number }
  }

  function chapterNodes(): GraphNode[] {
    return [
      makeNode({ id: "ch:1", label: "第1章", type: "chapter", path: "/p/test/wiki/chapters/第1章.md", linkCount: 1, community: 0 }),
      makeNode({ id: "ch:5", label: "第5章", type: "chapter", path: "/p/test/wiki/chapters/第5章.md", linkCount: 1, community: 0 }),
    ]
  }

  async function renderChapterGraph() {
    mocks.buildWikiGraph.mockResolvedValue({ nodes: chapterNodes(), edges: [], communities: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT })
    const utils = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    await waitForGraph()
    await waitFor(() => {
      expect(screen.getByTestId("graph-chapter-timeline-slider")).toBeTruthy()
    })
    return utils
  }

  function rightClickNode(node: string) {
    fireSigmaEvent("rightClickNode", {
      node,
      event: { original: new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }) },
      preventSigmaDefault: vi.fn(),
    })
  }

  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    dashFlags.throwOnLoad = false
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("dashboard 隐藏键读取抛错时降级为空集（画布不过滤）", async () => {
    localStorage.setItem(DASH_KEY, JSON.stringify(["character"]))
    dashFlags.throwOnLoad = true
    try {
      const { unmount } = await renderLoadedGraph()
      await waitFor(() => {
        // 降级为空集：dashboard 的 character 隐藏失效，仅 overview 预设剔除 custom-type → 3
        expect(lastStats().nodeCount).toBe(4)
        expect(lastStats().filteredNodeCount).toBe(3)
      })
      unmount()
    } finally {
      dashFlags.throwOnLoad = false
    }
  })

  it("双击节点档案读取失败走 console.error 且不切视图", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      mocks.readFile.mockRejectedValueOnce(new Error("disk gone"))
      vi.mocked(mocks.state.setActiveView).mockClear()
      await renderLoadedGraph()
      fireSigmaEvent("doubleClickNode", { node: "n1" })
      await waitFor(() => {
        expect(errSpy).toHaveBeenCalledWith("Failed to open wiki page:", expect.anything())
      })
      expect(mocks.state.setActiveView).not.toHaveBeenCalledWith("wiki")
    } finally {
      errSpy.mockRestore()
    }
  })

  it("空图谱点击去导入资料切到 sources", async () => {
    mocks.buildWikiGraph.mockResolvedValue({ nodes: [], edges: [], communities: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    vi.mocked(mocks.state.setActiveView).mockClear()
    setState({ project: PROJECT, novelMode: true })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByText("去导入资料")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("去导入资料"))
    expect(mocks.state.setActiveView).toHaveBeenCalledWith("sources")
    unmount()
  })

  it("抽屉打开完整 Wiki 档案：读档成功后跳 wiki", async () => {
    mocks.readFile.mockResolvedValue("# Alpha\n\n正文")
    const { unmount } = await renderLoadedGraph()
    fireSigmaEvent("clickNode", { node: "n1" })
    await waitFor(() => {
      expect(screen.getByTestId("node-inspector-drawer")).toBeTruthy()
    })
    mocks.readFile.mockClear()
    vi.mocked(mocks.state.setActiveView).mockClear()
    fireEvent.click(screen.getByText("打开完整 Wiki 档案"))
    await waitFor(() => {
      expect(mocks.readFile).toHaveBeenCalledWith("/p/test/wiki/chapters/alpha.md")
    })
    await waitFor(() => {
      expect(mocks.state.setActiveView).toHaveBeenCalledWith("wiki")
    })
    unmount()
  })

  it("抽屉打开档案读失败走 console.error 且不切视图", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      mocks.readFile.mockResolvedValue("# Alpha\n\n正文")
      const { unmount } = await renderLoadedGraph()
      fireSigmaEvent("clickNode", { node: "n1" })
      await waitFor(() => {
        expect(screen.getByTestId("node-inspector-drawer")).toBeTruthy()
      })
      mocks.readFile.mockRejectedValueOnce(new Error("disk gone"))
      vi.mocked(mocks.state.setActiveView).mockClear()
      fireEvent.click(screen.getByText("打开完整 Wiki 档案"))
      await waitFor(() => {
        expect(errSpy).toHaveBeenCalledWith("Failed to open wiki page:", expect.anything())
      })
      expect(mocks.state.setActiveView).not.toHaveBeenCalledWith("wiki")
      unmount()
    } finally {
      errSpy.mockRestore()
    }
  })

  it("抽屉打开档案：目标被时间轴滤掉时直接返回", async () => {
    mocks.readFile.mockResolvedValue("# 第5章\n\n正文")
    const { unmount } = await renderChapterGraph()
    fireSigmaEvent("clickNode", { node: "ch:5" })
    await waitFor(() => {
      expect(screen.getByTestId("node-inspector-drawer")).toBeTruthy()
    })
    mocks.readFile.mockClear()
    vi.mocked(mocks.state.setActiveView).mockClear()
    // 时间轴收到第 1 章：ch:5 被滤出 timelineGraph，但抽屉仍展示全量节点
    fireEvent.change(screen.getByTestId("graph-chapter-timeline-slider"), { target: { value: "1" } })
    await waitFor(() => {
      expect(screen.getByTestId("graph-chapter-timeline-reset")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("打开完整 Wiki 档案"))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100))
    })
    expect(mocks.readFile).not.toHaveBeenCalled()
    expect(mocks.state.setActiveView).not.toHaveBeenCalledWith("wiki")
    unmount()
  })

  it("抽屉关闭按钮清空选中态", async () => {
    mocks.readFile.mockResolvedValue("# Alpha\n\n正文")
    const { unmount } = await renderLoadedGraph()
    fireSigmaEvent("clickNode", { node: "n1" })
    await waitFor(() => {
      expect(screen.getByTestId("node-inspector-drawer")).toBeTruthy()
    })
    const drawer = screen.getByTestId("node-inspector-drawer")
    fireEvent.click(within(drawer).getByRole("button", { name: "关闭详情面板" }))
    await waitFor(() => {
      expect(screen.queryByTestId("node-inspector-drawer")).toBeNull()
    })
    unmount()
  })

  it("焦点模式：深度切换 2 跳后再全图关闭", async () => {
    const { unmount } = await renderLoadedGraph()
    fireEvent.click(screen.getByText("聚焦模式"))
    await waitFor(() => {
      expect(screen.getByTestId("graph-focus-depth-2")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("graph-focus-depth-2"))
    // 2 跳激活态高亮
    expect(screen.getByTestId("graph-focus-depth-2").className).toContain("bg-background")
    fireEvent.click(screen.getByText("全图"))
    await waitFor(() => {
      expect(screen.getByText("聚焦模式")).toBeTruthy()
    })
    unmount()
  })

  it("章节时间轴：滑到第 1 章后重置回全量", async () => {
    const { unmount } = await renderChapterGraph()
    fireEvent.change(screen.getByTestId("graph-chapter-timeline-slider"), { target: { value: "1" } })
    await waitFor(() => {
      expect(screen.getByTestId("graph-chapter-timeline-reset")).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId("graph-chapter-timeline-reset"))
    await waitFor(() => {
      expect(screen.queryByTestId("graph-chapter-timeline-reset")).toBeNull()
    })
    unmount()
  })

  it("节点菜单设为焦点：切焦点并关闭菜单", async () => {
    const { unmount } = await renderLoadedGraph()
    rightClickNode("n1")
    await waitFor(() => expect(screen.getByText("设为焦点")).toBeTruthy())
    fireEvent.click(screen.getByText("设为焦点"))
    // 焦点覆盖开启 → 聚焦 pill 出现；菜单关闭
    await waitFor(() => {
      expect(screen.getByTestId("graph-focus-depth-1")).toBeTruthy()
    })
    expect(screen.queryByText("设为焦点")).toBeNull()
    unmount()
  })

  it("节点菜单批量提取：打开范围弹层并可关闭", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const { unmount } = await renderLoadedGraph()
      rightClickNode("n1")
      await waitFor(() => expect(screen.getByTestId("graph-batch-extract")).toBeTruthy())
      fireEvent.click(screen.getByTestId("graph-batch-extract"))
      await waitFor(() => {
        expect(screen.getByTestId("batch-extract-scope-dialog")).toBeTruthy()
      })
      const dialog = screen.getByTestId("batch-extract-scope-dialog")
      fireEvent.click(within(dialog).getByLabelText("关闭"))
      await waitFor(() => {
        expect(screen.queryByTestId("batch-extract-scope-dialog")).toBeNull()
      })
      unmount()
    } finally {
      errSpy.mockRestore()
    }
  })
})


describe("GraphView — W6 分支补齐（本轮战役）", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
    document.body.dataset.panelResizing = ""
    delete document.body.dataset.panelResizing
  })

  it("并发重载：旧请求迟到被代次守卫丢弃（仍 loading，不回填旧图）", async () => {
    const resolvers: Array<(v: typeof BASIC_RESULT) => void> = []
    mocks.buildWikiGraph.mockImplementation(
      () =>
        new Promise<typeof BASIC_RESULT>((res) => {
          resolvers.push(res)
        }),
    )
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT })
    const { rerender, unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("graph-loading-skeleton")).toBeTruthy()
    })
    // 第二次加载启动（代次 +1），旧请求随即迟到返回
    setState({ dataVersion: 5 })
    await act(async () => {
      rerender(<GraphView />)
    })
    expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(2)
    await act(async () => {
      resolvers[0]!(BASIC_RESULT)
    })
    // 旧代次结果被丢弃：仍在 loading，不回填、不报错
    expect(screen.getByTestId("graph-loading-skeleton")).toBeTruthy()
    expect(sigma.getGraph()).toBeNull()
    expect(screen.queryByText("重试")).toBeNull()
    // 当前代次返回 → 正常渲染
    await act(async () => {
      resolvers[1]!(BASIC_RESULT)
    })
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    await waitForGraph()
    unmount()
  })

  it("并发重载：旧请求迟到失败不报错（仍 loading，等当前请求）", async () => {
    let rejectFirst!: (reason: unknown) => void
    const resolvers: Array<(v: typeof BASIC_RESULT) => void> = []
    mocks.buildWikiGraph
      .mockImplementationOnce(
        () =>
          new Promise<typeof BASIC_RESULT>((_res, rej) => {
            rejectFirst = rej
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<typeof BASIC_RESULT>((res) => {
            resolvers.push(res)
          }),
      )
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT })
    const { rerender, unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("graph-loading-skeleton")).toBeTruthy()
    })
    setState({ dataVersion: 5 })
    await act(async () => {
      rerender(<GraphView />)
    })
    expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(2)
    await act(async () => {
      rejectFirst(new Error("stale boom"))
    })
    // 旧代次失败被吞掉：无错误页，仍在 loading
    expect(screen.getByTestId("graph-loading-skeleton")).toBeTruthy()
    expect(screen.queryByText("重试")).toBeNull()
    await act(async () => {
      resolvers[0]!(BASIC_RESULT)
    })
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    unmount()
  })

  it("双击未知节点直接返回（不切视图、不读档）", async () => {
    mocks.readFile.mockResolvedValue("file content")
    const { unmount } = await renderLoadedGraph()
    vi.mocked(mocks.state.setActiveView).mockClear()
    fireSigmaEvent("doubleClickNode", { node: "ghost-node" })
    expect(mocks.state.setActiveView).not.toHaveBeenCalled()
    expect(mocks.readFile).not.toHaveBeenCalled()
    unmount()
  })

  it("抽屉选中节点在重载后消失 → 抽屉关闭（inspector 回退 null）", async () => {
    mocks.readFile.mockResolvedValue("file content")
    const { rerender, unmount } = await renderLoadedGraph()
    fireSigmaEvent("clickNode", { node: "n1" })
    await waitFor(() => {
      expect(screen.getByTestId("node-inspector-drawer")).toBeTruthy()
    })
    // 重载后图谱不再包含 n1：抽屉展示节点查无此人 → 关闭
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        makeNode({
          id: "n9",
          label: "Nova",
          type: "character",
          path: "/p/test/wiki/characters/nova.md",
          linkCount: 1,
          community: 0,
        }),
      ],
      edges: [],
      communities: [],
    })
    setState({ dataVersion: 5 })
    await act(async () => {
      rerender(<GraphView />)
    })
    await waitFor(() => {
      expect(screen.queryByTestId("node-inspector-drawer")).toBeNull()
    })
    unmount()
  })

  it("边 reducer：dimmed 且无 size 时回退 0.3 基线", async () => {
    const { unmount } = await renderLoadedGraph()
    const settings = sigma.getSettings() as {
      edgeReducer: (edge: string, attrs: Record<string, unknown>) => Record<string, unknown>
    }
    const dimmed = settings.edgeReducer("n1->n2", { dimmed: true })
    expect(dimmed.size).toBeCloseTo(0.15)
    expect(dimmed.color).toBeTruthy()
    unmount()
  })

  it("缺 linkCount 的节点按 0 计入孤立高亮", async () => {
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        { ...makeNode({ id: "na", label: "无计数", type: "character" }), linkCount: undefined as never },
        makeNode({ id: "nb", label: "计数正常", type: "event", linkCount: 5 }),
      ],
      edges: [],
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT })
    const { unmount } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("sigma-container")).toBeTruthy()
    })
    await waitForGraph()
    fireEvent.click(screen.getByTestId("graph-orphan-filter-toggle"))
    const liveGraph = () =>
      sigma.getGraph() as {
        getNodeAttribute: (node: string, key: string) => unknown
      }
    await waitFor(() => {
      // linkCount 缺失 → 按 0 计 → 孤立高亮；计数 5 → 置灰
      expect(liveGraph().getNodeAttribute("na", "insightHighlight")).toBe(true)
    })
    expect(liveGraph().getNodeAttribute("nb", "dimmed")).toBe(true)
    unmount()
  })

  it("聚焦开启后隐藏全部类型 → 时间轴为空，焦点胶囊隐藏（不崩）", async () => {
    const { unmount } = await renderLoadedGraph({ graphShowFilters: true })
    fireEvent.click(screen.getByText("聚焦模式"))
    await waitFor(() => {
      expect(screen.getByText("1跳")).toBeTruthy()
    })
    // 隐藏全部节点类型 → 过滤后时间轴为空 → neighborhood 为空 → 胶囊隐藏
    for (const cb of screen.getAllByRole("checkbox")) {
      fireEvent.click(cb)
    }
    await waitFor(() => {
      expect(screen.queryByText("1跳")).toBeNull()
    })
    expect(screen.queryByText("聚焦模式")).toBeNull()
    unmount()
  })

  it("章节滑块拉到最大 → 回到全量并隐藏重置按钮", async () => {
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        makeNode({ id: "ch:1", label: "第1章", type: "chapter", path: "/p/test/wiki/chapters/1.md", linkCount: 2, community: 0 }),
        makeNode({ id: "ch:5", label: "第5章", type: "chapter", path: "/p/test/wiki/chapters/5.md", linkCount: 2, community: 0 }),
        makeNode({ id: "n1", label: "主角", type: "character", path: "/p/test/wiki/characters/a.md", linkCount: 2, community: 0 }),
      ],
      edges: [
        makeEdge({ source: "n1", target: "ch:1", weight: 5 }),
        makeEdge({ source: "n1", target: "ch:5", weight: 5 }),
      ],
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    setState({ project: PROJECT, novelMode: true })
    const { unmount } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("graph-chapter-timeline")).toBeTruthy())
    const slider = screen.getByTestId("graph-chapter-timeline-slider") as HTMLInputElement
    fireEvent.change(slider, { target: { value: "1" } })
    await waitFor(() => {
      expect(screen.getByTestId("graph-chapter-timeline-reset")).toBeTruthy()
    })
    // 拉回最大值 → 回到全量（setMaxChapter(null)），重置按钮消失
    fireEvent.change(slider, { target: { value: "5" } })
    await waitFor(() => {
      expect(screen.queryByTestId("graph-chapter-timeline-reset")).toBeNull()
    })
    unmount()
  })

  it("焦点邻域无省略边时不渲染收起提示", async () => {
    mocks.buildWikiGraph.mockResolvedValue({
      nodes: [
        makeNode({ id: "a", label: "甲", type: "character", path: "/p/test/wiki/characters/a.md", linkCount: 2, community: 0 }),
        makeNode({ id: "b", label: "乙", type: "event", path: "/p/test/wiki/events/b.md", linkCount: 1, community: 0 }),
      ],
      edges: [makeEdge({ source: "a", target: "b", weight: 5, relation: "APPEARS_IN" })],
      communities: [],
    })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    // 收起提示挂在过滤器面板内：必须打开面板才会求值该分支
    setState({ project: PROJECT, novelMode: true, graphShowFilters: true })
    const { unmount } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    await waitForGraph()
    fireEvent.click(screen.getByText("聚焦模式"))
    await waitFor(() => {
      expect(screen.getByText("1跳")).toBeTruthy()
    })
    // neighborhood 非空（胶囊在）但 omitted 为 0 → 面板统计区无收起提示
    expect(screen.queryByText(/已收起/)).toBeNull()
    unmount()
  })

  it("焦点邻域有省略边时渲染收起提示", async () => {
    // 与 LOD 用例同构的稠密图（60 节点 160 边，d0 有 59 个邻居 → 40 上限裁剪）
    const nodes = Array.from({ length: 60 }, (_, i) =>
      makeNode({
        id: `w6d${i}`,
        label: `节点${i}`,
        type: "character",
        path: `/p/test/wiki/characters/${i}.md`,
        linkCount: 2,
        community: i % 3,
      }),
    )
    const edges: GraphEdge[] = []
    for (let i = 0; i < 60 && edges.length < 160; i++) {
      for (let j = i + 1; j < 60 && edges.length < 160; j++) {
        edges.push(makeEdge({ source: `w6d${i}`, target: `w6d${j}`, weight: 3, relation: "KNOWS" }))
      }
    }
    mocks.buildWikiGraph.mockResolvedValue({ nodes, edges, communities: [] })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" })
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    // 收起提示挂在过滤器面板内：必须打开面板才会求值该分支
    setState({ project: PROJECT, novelMode: true, graphShowFilters: true })
    const { unmount } = render(<GraphView />)
    await waitFor(() => expect(screen.getByTestId("sigma-container")).toBeTruthy())
    await waitForGraph()
    fireEvent.click(screen.getByText("聚焦模式"))
    await waitFor(() => {
      expect(screen.getByText("1跳")).toBeTruthy()
    })
    // 60 节点 160 边：焦点 1 跳邻居被 40 上限裁剪 → 省略数大于 0
    await waitFor(() => {
      expect(screen.getByText(/已收起/)).toBeTruthy()
    })
    unmount()
  })

  it("孤立高亮开启时点社区 → 先关孤立再聚焦社区", async () => {
    const { unmount } = await renderLoadedGraph({ graphColorMode: "community" })
    fireEvent.click(screen.getByTestId("graph-orphan-filter-toggle"))
    await waitFor(() => {
      expect(screen.getByTestId("graph-orphan-filter-toggle").getAttribute("aria-pressed")).toBe(
        "true",
      )
    })
    const legend = screen.getByTestId("graph-community-legend")
    fireEvent.click(within(legend).getByTitle("点击聚焦该社区"))
    const liveGraph = () =>
      sigma.getGraph() as {
        getNodeAttribute: (node: string, key: string) => unknown
      }
    await waitFor(() => {
      expect(screen.getByTestId("graph-orphan-filter-toggle").getAttribute("aria-pressed")).toBe(
        "false",
      )
    })
    await waitFor(() => {
      expect(liveGraph().getNodeAttribute("n1", "insightHighlight")).toBe(true)
    })
    unmount()
  })
})

describe("MOD-12 GraphView .canvas 导出/导入预览与 GraphInsightsPanel", () => {
  beforeEach(() => {
    resetBaseline()
    setupDomGlobals()
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn() as never
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView
  })

  it("导出 .canvas 通过 pickSave 写入合法 JSON Canvas 1.0 文档并提示成功", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    mocks.pickSave.mockResolvedValueOnce("/p/test/out.canvas")
    mocks.writeFileAtomic.mockResolvedValueOnce(undefined)
    const { unmount } = await renderLoadedGraph()

    fireEvent.click(screen.getByTestId("graph-export-canvas-btn"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1))
    const [outPath, raw] = mocks.writeFileAtomic.mock.calls[0] as [string, string]
    expect(outPath).toBe("/p/test/out.canvas")
    const parsed = JSON.parse(raw) as { nodes: unknown[]; edges: unknown[]; groups: unknown[] }
    expect(Array.isArray(parsed.nodes)).toBe(true)
    expect(Array.isArray(parsed.edges)).toBe(true)
    expect(Array.isArray(parsed.groups)).toBe(true)
    expect(mocks.openMocks.toastSuccess).toHaveBeenCalled()
    unmount()
  })

  it("导入 .canvas 先校验与预览差异，仅点击确认合并后才更新图谱", async () => {
    mocks.findSurprisingConnections.mockReturnValue([])
    mocks.detectKnowledgeGaps.mockReturnValue([])
    const { unmount } = await renderLoadedGraph()

    fireEvent.click(screen.getByTestId("graph-import-canvas-btn"))
    expect(screen.getByTestId("graph-canvas-import-panel")).toBeTruthy()

    // 1) 非法 JSON → 展示校验错误，不修改图谱
    fireEvent.change(screen.getByTestId("graph-import-canvas-textarea"), { target: { value: "{bad" } })
    fireEvent.click(screen.getByTestId("graph-import-canvas-parse-btn"))
    expect(screen.getByTestId("graph-canvas-import-error")).toBeTruthy()
    expect(screen.queryByTestId("graph-canvas-import-preview")).toBeNull()

    // 2) 合法 JSON Canvas 1.0（通过选择文件触发）→ 预览新增节点与连线
    const incomingCanvas = JSON.stringify({
      nodes: [
        { id: "n1", type: "text", x: 0, y: 0, width: 200, height: 80, text: "Alpha", color: "1" },
        { id: "canvas-new", type: "text", x: 260, y: 0, width: 200, height: 80, text: "新设定节点", color: "1" },
      ],
      edges: [
        { id: "e-new", fromNode: "n1", fromSide: "right", toNode: "canvas-new", toSide: "left", label: "BELONGS_TO" },
      ],
    })
    mocks.pickOpen.mockResolvedValueOnce("/p/test/import.canvas")
    mocks.readFile.mockResolvedValueOnce(incomingCanvas)
    fireEvent.click(screen.getByTestId("graph-import-canvas-pick-btn"))
    await waitFor(() => expect(screen.getByTestId("graph-canvas-import-preview")).toBeTruthy())

    // 未点确认前，图谱节点尚未合并
    const liveBefore = sigma.getGraph() as { hasNode: (id: string) => boolean }
    expect(liveBefore.hasNode("canvas-new")).toBe(false)

    // 确认合并 → 图谱出现新节点
    fireEvent.click(screen.getByTestId("graph-canvas-confirm-merge"))
    await waitFor(() => {
      const liveAfter = sigma.getGraph() as { hasNode: (id: string) => boolean }
      expect(liveAfter.hasNode("canvas-new")).toBe(true)
    })
    unmount()
  })

  it("GraphInsightsPanel 支持渲染意外连接与知识缺口、点击高亮与关闭/忽略", () => {
    const onClose = vi.fn()
    const onDismiss = vi.fn()
    const onHighlight = vi.fn()
    const { unmount } = render(
      <GraphInsightsPanel
        surprisingConns={[
          { source: makeNode({ id: "n1", label: "Alpha" }), target: makeNode({ id: "n2", label: "Beta" }), reasons: ["跨社区"], key: "k1" } as never,
        ]}
        knowledgeGaps={[
          { type: "isolated-node", title: "孤立缺口", description: "缺少连线", nodeIds: ["n1"], suggestion: "补充关系" } as never,
        ]}
        dismissedInsights={new Set()}
        highlightedNodes={new Set()}
        onClose={onClose}
        onDismissConnection={onDismiss}
        onHighlightNodes={onHighlight}
      />,
    )
    expect(screen.getByText("Alpha ↔ Beta")).toBeTruthy()
    expect(screen.getByText("孤立缺口")).toBeTruthy()
    fireEvent.click(screen.getByText("Alpha ↔ Beta"))
    expect(onHighlight).toHaveBeenCalledWith(new Set(["n1", "n2"]))
    fireEvent.click(screen.getByText("孤立缺口"))
    expect(onHighlight).toHaveBeenCalledWith(new Set(["n1"]))
    const closeBtns = screen.getAllByLabelText("关闭洞察")
    fireEvent.click(closeBtns[0])
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.click(closeBtns[1])
    expect(onDismiss).toHaveBeenCalledWith("k1", false)
    unmount()
  })
})
