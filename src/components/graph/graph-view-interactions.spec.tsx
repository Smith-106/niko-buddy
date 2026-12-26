// @vitest-environment jsdom
import React, { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react"
import Graph from "graphology"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import type { ForeshadowingStore } from "@/lib/novel/memory"
import { getGraphVisualSettings } from "@/lib/graph-layout"
import zhLocale from "@/i18n/zh.json"

const RESOLVED_ZH_KEYS = new Set([
  "graph.jumpToEditor",
  "graph.setAsFocus",
])

function lookupZhLocale(key: string): string | undefined {
  let o: unknown = zhLocale
  for (const p of key.split(".")) {
    if (o == null || typeof o !== "object") return undefined
    o = (o as Record<string, unknown>)[p]
  }
  return typeof o === "string" ? o : undefined
}

configure({ asyncUtilTimeout: 10000 })
vi.setConfig({ testTimeout: 30_000 })
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

// ── Captured child props for deterministic GraphView callback coverage ──

type AnyProps = Record<string, unknown>

const captured = vi.hoisted(() => ({
  emptyState: null as AnyProps | null,
  topSearchBar: null as AnyProps | null,
  interopBar: null as AnyProps | null,
  frostedBar: null as AnyProps | null,
  stage: null as AnyProps | null,
  timelineBar: null as AnyProps | null,
  filterPill: null as AnyProps | null,
  filterPanel: null as AnyProps | null,
  rightWorkbench: null as AnyProps | null,
}))

interface MockWikiState {
  project: { id: string; name: string; path: string } | null
  theme: string
  novelMode: boolean
  dataVersion: number
  graphColorMode: "type" | "community"
  setGraphColorMode: (mode: "type" | "community") => void
  graphDisplayMode: "graph" | "document" | "mindmap"
  graphMode: "overview" | "character" | "foreshadowing"
  graphLabelDisplayMode: "all" | "focused" | "auto"
  graphEdgeColorHex: string
  graphEdgeStrengthPercent: number
  graphEdgeStyle: "curve" | "line" | "arrow"
  graphEdgeLabelsAlwaysVisible: boolean
  graphShowFilters: boolean
  setGraphShowFilters?: (open: boolean) => void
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
  const state: MockWikiState = {
    project: null,
    theme: "light",
    novelMode: true,
    dataVersion: 0,
    graphColorMode: "type",
    setGraphColorMode: vi.fn((mode: "type" | "community") => {
      state.graphColorMode = mode
    }),
    graphDisplayMode: "graph",
    graphMode: "overview",
    graphLabelDisplayMode: "all",
    graphEdgeColorHex: "#7f8ea3",
    graphEdgeStrengthPercent: 100,
    graphEdgeStyle: "curve",
    graphEdgeLabelsAlwaysVisible: false,
    graphShowFilters: false,
    setGraphShowFilters: vi.fn((open: boolean) => {
      state.graphShowFilters = open
    }),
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
    findSurprisingConnections: vi.fn(),
    detectKnowledgeGaps: vi.fn(),
    buildEditableGraphNodePage: vi.fn(),
    connectGraphNodesInWiki: vi.fn(),
    dashboardHiddenTypes: new Set<string>(),
    toastError: vi.fn(),
    toastSuccess: vi.fn(),
    toastInfo: vi.fn(),
    t: vi.fn((key: string, opts?: Record<string, unknown>) => {
      if (opts && typeof opts.defaultValue === "string") return opts.defaultValue
      if (RESOLVED_ZH_KEYS.has(key)) return lookupZhLocale(key) ?? key
      return key
    }),
  }
})

const sigmaState = vi.hoisted(() => ({
  sigmaImpl: null as unknown,
  loadGraph: vi.fn<(...args: unknown[]) => unknown>(),
  handlers: {} as Record<string, (...args: never[]) => void>,
  computeLayout: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}))

// ── Module mocks ────────────────────────────────────────────────────

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: MockWikiState) => unknown) => selector(mocks.state),
      { getState: () => mocks.state },
    ),
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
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
  }
})

vi.mock("@/lib/wiki-graph", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki-graph")>()
  return {
    ...actual,
    buildWikiGraph: mocks.buildWikiGraph,
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: mocks.loadForeshadowingTracker,
  }
})

vi.mock("@/lib/graph-insights", () => ({
  findSurprisingConnections: mocks.findSurprisingConnections,
  detectKnowledgeGaps: mocks.detectKnowledgeGaps,
}))

vi.mock("@/lib/graph-node-page", () => ({
  buildEditableGraphNodePage: mocks.buildEditableGraphNodePage,
}))

vi.mock("@/lib/graph-relation-writer", () => ({
  connectGraphNodesInWiki: mocks.connectGraphNodesInWiki,
}))

vi.mock("@/components/novel/dashboard-filter-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/novel/dashboard-filter-storage")>()
  return {
    ...actual,
    loadDashboardHiddenTypes: () => new Set(mocks.dashboardHiddenTypes),
  }
})

vi.mock("@/lib/toast", () => ({
  toast: {
    error: mocks.toastError,
    success: mocks.toastSuccess,
    info: mocks.toastInfo,
  },
}))

vi.mock("sigma/rendering", () => ({
  EdgeArrowProgram: class {},
  EdgeClampedProgram: class {},
  EdgeLineProgram: class {},
}))

vi.mock("@sigma/edge-curve", () => ({
  default: class {},
}))

vi.mock("@react-sigma/core", () => ({
  useSigma: () => sigmaState.sigmaImpl,
  useLoadGraph: () => (...args: unknown[]) => sigmaState.loadGraph(...args),
  useRegisterEvents: () => (handlers: Record<string, (...args: never[]) => void>) => {
    sigmaState.handlers = handlers
  },
}))

vi.mock("./use-graph-layout-worker", () => ({
  useGraphLayoutWorker: () => ({
    computeLayout: (...args: unknown[]) => sigmaState.computeLayout(...args),
  }),
}))

vi.mock("./graph-view-stage", () => ({
  GraphEmptyStateView: (props: AnyProps) => {
    captured.emptyState = props
    return React.createElement("div", { "data-testid": "mock-empty-state" })
  },
  GraphCanvasInteropBar: (props: AnyProps) => {
    captured.interopBar = props
    return React.createElement("div", { "data-testid": "mock-interop-bar" })
  },
  GraphCanvasStage: (props: AnyProps) => {
    captured.stage = props
    return React.createElement("div", { "data-testid": "mock-canvas-stage" })
  },
  GraphChapterTimelineBar: (props: AnyProps) => {
    captured.timelineBar = props
    return React.createElement("div", { "data-testid": "mock-timeline-bar" })
  },
}))

vi.mock("./graph-top-toolbar", () => ({
  GraphTopSearchBar: (props: AnyProps) => {
    captured.topSearchBar = props
    return React.createElement("div", { "data-testid": "mock-top-search-bar" })
  },
  GraphFrostedCanvasBar: (props: AnyProps) => {
    captured.frostedBar = props
    return React.createElement("div", { "data-testid": "mock-frosted-bar" })
  },
}))

vi.mock("./graph-interactive-filter-panel", () => ({
  GraphFilterCanvasTogglePill: (props: AnyProps) => {
    captured.filterPill = props
    return React.createElement("div", { "data-testid": "mock-filter-pill" })
  },
  GraphInteractiveFilterPanel: (props: AnyProps) => {
    captured.filterPanel = props
    return React.createElement("div", { "data-testid": "mock-filter-panel" })
  },
}))

vi.mock("./graph-right-workbench", () => ({
  GraphRightWorkbench: (props: AnyProps) => {
    captured.rightWorkbench = props
    return React.createElement("div", { "data-testid": "mock-right-workbench" })
  },
}))

import { GraphView, parseChapterNumber } from "./graph-view"
import { GraphConnectModal } from "./graph-connect-modal"
import {
  CameraFocusController,
  EventHandler,
  GraphLoader,
  HighlightManager,
  SigmaCameraResetTrigger,
  SigmaResizeRefresher,
  __resetGraphLayoutCachesForTests,
} from "./sigma-graph-views"

// ── Shared helpers ──────────────────────────────────────────────────

const PROJECT = { id: "p1", name: "Demo", path: "/proj/demo" }

function makeNode(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: "n1",
    label: "林烬",
    type: "character",
    path: "/proj/demo/wiki/characters/lin.md",
    linkCount: 3,
    community: 0,
    ...overrides,
  }
}

function makeEdge(overrides: Partial<GraphEdge> = {}): GraphEdge {
  return {
    source: "n1",
    target: "n2",
    weight: 4,
    relation: "ALLY_OF",
    ...overrides,
  }
}

function makeSampleGraph(): { nodes: GraphNode[]; edges: GraphEdge[]; communities: CommunityInfo[] } {
  const nodes: GraphNode[] = [
    makeNode({ id: "n1", label: "林烬", type: "character", path: "/proj/demo/wiki/characters/lin.md", linkCount: 5, community: 0 }),
    makeNode({ id: "n2", label: "苏青", type: "character", path: "/proj/demo/wiki/characters/su.md", linkCount: 4, community: 0 }),
    makeNode({ id: "ch1", label: "第1章 起始", type: "chapter", path: "/proj/demo/chapters/01.md", linkCount: 3, community: 1 }),
    makeNode({ id: "ch2", label: "第2章 暗潮", type: "chapter", path: "/proj/demo/chapters/02.md", linkCount: 1, community: 1 }),
    makeNode({ id: "fo1", label: "断剑伏笔", type: "foreshadowing", path: "/proj/demo/wiki/fo1.md", linkCount: 1, community: 1 }),
    makeNode({ id: "mystery", label: "自定义类型", type: "custom-unknown", path: "/proj/demo/wiki/custom.md", linkCount: 0, community: 2 }),
  ]
  const edges: GraphEdge[] = [
    makeEdge({ source: "n1", target: "n2", weight: 5, relation: "ALLY_OF" }),
    makeEdge({ source: "n1", target: "ch1", weight: 4, relation: "APPEARS_IN" }),
    makeEdge({ source: "ch2", target: "n1", weight: 3, relation: "APPEARS_IN" }),
    makeEdge({ source: "n1", target: "fo1", weight: 3, relation: "FORESHADOWS" }),
  ]
  const communities: CommunityInfo[] = [
    { id: 0, nodeCount: 2, topNodes: ["林烬"], cohesion: 0.9 },
    { id: 1, nodeCount: 3, topNodes: ["第1章 起始"], cohesion: 0.7 },
  ]
  return { nodes, edges, communities }
}

function resetMocks(): void {
  captured.emptyState = null
  captured.topSearchBar = null
  captured.interopBar = null
  captured.frostedBar = null
  captured.stage = null
  captured.timelineBar = null
  captured.filterPill = null
  captured.filterPanel = null
  captured.rightWorkbench = null

  mocks.readFile.mockReset()
  mocks.writeFileAtomic.mockReset()
  mocks.createDirectory.mockReset()
  mocks.fileExists.mockReset()
  mocks.pickOpen.mockReset()
  mocks.pickSave.mockReset()
  mocks.buildWikiGraph.mockReset()
  mocks.loadForeshadowingTracker.mockReset()
  mocks.findSurprisingConnections.mockReset()
  mocks.detectKnowledgeGaps.mockReset()
  mocks.buildEditableGraphNodePage.mockReset()
  mocks.connectGraphNodesInWiki.mockReset()
  mocks.dashboardHiddenTypes = new Set<string>()
  mocks.toastError.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.toastInfo.mockReset()

  mocks.state.project = null
  mocks.state.theme = "light"
  mocks.state.novelMode = true
  mocks.state.dataVersion = 0
  mocks.state.graphColorMode = "type"
  mocks.state.graphDisplayMode = "graph"
  mocks.state.graphMode = "overview"
  mocks.state.graphLabelDisplayMode = "all"
  mocks.state.graphEdgeColorHex = "#7f8ea3"
  mocks.state.graphEdgeStrengthPercent = 100
  mocks.state.graphEdgeStyle = "curve"
  mocks.state.graphEdgeLabelsAlwaysVisible = false
  mocks.state.graphShowFilters = false
  mocks.state.setGraphShowFilters = vi.fn((open: boolean) => {
    mocks.state.graphShowFilters = open
  })
  mocks.state.selectedFile = null
  mocks.state.embeddingConfig = { enabled: false, model: "" }
  ;(mocks.state.setSelectedFile as ReturnType<typeof vi.fn>).mockClear()
  ;(mocks.state.setFileContent as ReturnType<typeof vi.fn>).mockClear()
  ;(mocks.state.setPendingEditorHighlight as ReturnType<typeof vi.fn>).mockClear()
  ;(mocks.state.setActiveView as ReturnType<typeof vi.fn>).mockClear()
  ;(mocks.state.bumpDataVersion as ReturnType<typeof vi.fn>).mockClear()
  ;(mocks.state.setGraphStats as ReturnType<typeof vi.fn>).mockClear()
  ;(mocks.state.setRefreshGraph as ReturnType<typeof vi.fn>).mockClear()
  ;(mocks.state.setGraphColorMode as ReturnType<typeof vi.fn>).mockClear()

  mocks.findSurprisingConnections.mockReturnValue([])
  mocks.detectKnowledgeGaps.mockReturnValue([])
  mocks.loadForeshadowingTracker.mockResolvedValue({ items: [], lastUpdated: "" } as ForeshadowingStore)
  mocks.buildEditableGraphNodePage.mockReturnValue({
    path: "/proj/demo/wiki/characters/lin.md",
    pageId: "lin",
    title: "林烬",
    content: "# 林烬\n\n默认档案",
  })

  sigmaState.sigmaImpl = null
  sigmaState.loadGraph.mockReset()
  sigmaState.handlers = {}
  sigmaState.computeLayout.mockReset()
}

function fireSigmaHandler(name: string, payload?: unknown): void {
  const fn = sigmaState.handlers[name] as unknown as ((p?: unknown) => void) | undefined
  if (!fn) throw new Error(`Sigma handler "${name}" not registered`)
  act(() => {
    fn(payload)
  })
}

// ════════════════════════════════════════════════════════════════════
// 1. GraphConnectModal
// ════════════════════════════════════════════════════════════════════

describe("GraphConnectModal — full branch & interaction coverage", () => {
  beforeEach(() => {
    resetMocks()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("filters out source node, sorts by linkCount (including undefined), limits to 12, and searches by label/type", () => {
    const sourceNode = makeNode({ id: "src", label: "源角色", type: "character", linkCount: 10 })
    const manyNodes: GraphNode[] = [
      sourceNode,
      ...Array.from({ length: 14 }, (_, idx) =>
        makeNode({
          id: `t${idx}`,
          label: idx === 13 ? "特殊目标" : `目标${idx}`,
          type: idx === 1 ? "unknown_kind" : idx === 2 ? "location" : "character",
          linkCount: idx <= 1 ? (undefined as unknown as number) : idx,
        }),
      ),
    ]
    const onConnected = vi.fn()
    const onClose = vi.fn()

    render(
      <GraphConnectModal
        projectPath="/proj/demo"
        sourceNode={sourceNode}
        nodes={manyNodes}
        nodeTypeLabels={{ character: "角色", location: "地点" }}
        onConnected={onConnected}
        onClose={onClose}
      />,
    )

    expect(screen.queryByTestId("graph-connect-candidate-src")).toBeNull()
    expect(screen.getByTestId("graph-connect-candidate-t13")).toBeTruthy()
    // lowest linkCount nodes sliced off (>12)
    expect(screen.queryByTestId("graph-connect-candidate-t0")).toBeNull()
    // fallback type label when missing from nodeTypeLabels
    fireEvent.change(screen.getByTestId("graph-connect-target-search"), { target: { value: "unknown_kind" } })
    expect(screen.getByTestId("graph-connect-candidate-t1")).toBeTruthy()
    expect(screen.getByText("unknown_kind")).toBeTruthy()

    // search by label
    fireEvent.change(screen.getByTestId("graph-connect-target-search"), { target: { value: "特殊目标" } })
    expect(screen.getByTestId("graph-connect-candidate-t13")).toBeTruthy()

    // search with no results
    fireEvent.change(screen.getByTestId("graph-connect-target-search"), { target: { value: "不存在的节点" } })
    expect(screen.getByText("graph.searchNoResults")).toBeTruthy()

    // close buttons
    fireEvent.click(screen.getByLabelText("common.close"))
    fireEvent.click(screen.getByText("graph.cancel"))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it("clears targetId when sourceNode changes to match selected targetId and preserves otherwise", () => {
    const n1 = makeNode({ id: "n1", label: "甲" })
    const n2 = makeNode({ id: "n2", label: "乙" })
    const n3 = makeNode({ id: "n3", label: "丙" })
    const nodes = [n1, n2, n3]

    const { rerender } = render(
      <GraphConnectModal
        projectPath="/proj/demo"
        sourceNode={n1}
        nodes={nodes}
        nodeTypeLabels={{ character: "角色" }}
        onConnected={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId("graph-connect-candidate-n2"))
    expect((screen.getByTestId("graph-connect-submit-btn") as HTMLButtonElement).disabled).toBe(false)

    // change sourceNode to n3 (not matching targetId n2) -> keeps targetId
    rerender(
      <GraphConnectModal
        projectPath="/proj/demo"
        sourceNode={n3}
        nodes={nodes}
        nodeTypeLabels={{ character: "角色" }}
        onConnected={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    expect((screen.getByTestId("graph-connect-submit-btn") as HTMLButtonElement).disabled).toBe(false)

    // change sourceNode to n2 (matching targetId n2) -> resets targetId to ""
    rerender(
      <GraphConnectModal
        projectPath="/proj/demo"
        sourceNode={n2}
        nodes={nodes}
        nodeTypeLabels={{ character: "角色" }}
        onConnected={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    expect((screen.getByTestId("graph-connect-submit-btn") as HTMLButtonElement).disabled).toBe(true)
  })

  it("submits with quick pill, select change, reason/no-reason, deferred saving state, and error display", async () => {
    const n1 = makeNode({ id: "n1", label: "甲" })
    const n2 = makeNode({ id: "n2", label: "乙" })
    const onConnected = vi.fn()

    let resolveConnect!: (v: { relationLine: string; alreadyExists: boolean }) => void
    mocks.connectGraphNodesInWiki.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveConnect = resolve
        }),
    )

    render(
      <GraphConnectModal
        projectPath="/proj/demo"
        sourceNode={n1}
        nodes={[n1, n2]}
        nodeTypeLabels={{ character: "角色" }}
        onConnected={onConnected}
        onClose={vi.fn()}
      />,
    )

    // select target
    fireEvent.click(screen.getByTestId("graph-connect-candidate-n2"))

    // click a quick relation pill (ENEMY_OF)
    const pills = screen.getAllByRole("button", { pressed: false })
    fireEvent.click(pills[0])

    // change via select dropdown
    fireEvent.change(screen.getByTestId("graph-connect-relation-select"), { target: { value: "KNOWS" } })

    // submit without reason (tests reason: undefined branch) + deferred saving state
    fireEvent.click(screen.getByTestId("graph-connect-submit-btn"))
    expect(screen.getByTestId("graph-connect-submit-btn").textContent).toBe("graph.nmem.connecting")
    expect((screen.getByTestId("graph-connect-submit-btn") as HTMLButtonElement).disabled).toBe(true)

    await act(async () => {
      resolveConnect({ relationLine: "- KNOWS: [[乙]]", alreadyExists: false })
    })

    await waitFor(() => {
      expect(onConnected).toHaveBeenCalledWith({
        targetNode: n2,
        relationLine: "- KNOWS: [[乙]]",
        alreadyExists: false,
      })
    })
    expect(mocks.connectGraphNodesInWiki).toHaveBeenCalledWith({
      projectPath: "/proj/demo",
      sourceNode: n1,
      targetNode: n2,
      relation: "KNOWS",
      reason: undefined,
    })

    // submit with trimmed reason & rejection error path
    mocks.connectGraphNodesInWiki.mockRejectedValueOnce(new Error("disk locked"))
    fireEvent.change(screen.getByTestId("graph-connect-reason-input"), { target: { value: "  旧识  " } })
    fireEvent.click(screen.getByTestId("graph-connect-submit-btn"))

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe("disk locked")
    })
    expect(mocks.connectGraphNodesInWiki).toHaveBeenLastCalledWith({
      projectPath: "/proj/demo",
      sourceNode: n1,
      targetNode: n2,
      relation: "KNOWS",
      reason: "旧识",
    })
  })
})

// ════════════════════════════════════════════════════════════════════
// 2. sigma-graph-views.tsx
// ════════════════════════════════════════════════════════════════════

describe("sigma-graph-views — full component & branch coverage", () => {
  beforeEach(() => {
    resetMocks()
    __resetGraphLayoutCachesForTests()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("SigmaResizeRefresher covers missing ResizeObserver, getContainer error, non-Element, debounce, refresh error, and cleanup", async () => {
    const refresh = vi.fn()
    const getContainer = vi.fn<() => unknown>(() => document.createElement("div"))
    sigmaState.sigmaImpl = { getContainer, refresh }

    // 1. Missing ResizeObserver
    vi.stubGlobal("ResizeObserver", undefined)
    render(<SigmaResizeRefresher />)
    expect(refresh).not.toHaveBeenCalled()
    cleanup()

    // 2. Fake ResizeObserver
    const observers: Array<{ cb: () => void; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = []
    class FakeRO {
      observe = vi.fn()
      disconnect = vi.fn()
      unobserve = vi.fn()
      constructor(cb: () => void) {
        observers.push({ cb, observe: this.observe, disconnect: this.disconnect })
      }
    }
    vi.stubGlobal("ResizeObserver", FakeRO)

    // getContainer throws
    getContainer.mockImplementationOnce(() => {
      throw new Error("no container")
    })
    render(<SigmaResizeRefresher />)
    expect(observers).toHaveLength(0)
    cleanup()

    // non-Element container
    getContainer.mockReturnValueOnce({ style: {} })
    render(<SigmaResizeRefresher />)
    expect(observers).toHaveLength(0)
    cleanup()

    // debounce + refresh throwing + unmount with & without pending timer
    vi.useFakeTimers()
    refresh.mockImplementationOnce(() => {
      throw new Error("refresh fail")
    })
    const { unmount } = render(<SigmaResizeRefresher debounceMs={40} />)
    expect(observers).toHaveLength(1)
    await act(async () => {
      observers[0].cb()
      observers[0].cb()
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(refresh).toHaveBeenCalledTimes(1)

    // trigger pending timer then unmount
    await act(async () => {
      observers[0].cb()
    })
    unmount()
    expect(observers[0].disconnect).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(refresh).toHaveBeenCalledTimes(1)

    // unmount without pending timer
    const view2 = render(<SigmaResizeRefresher />)
    view2.unmount()
    expect(observers[1].disconnect).toHaveBeenCalledTimes(1)
  })

  it("SigmaCameraResetTrigger skips initial signal, resets on change, and catches errors", () => {
    const animatedReset = vi.fn()
    sigmaState.sigmaImpl = { getCamera: () => ({ animatedReset }) }

    const { rerender } = render(<SigmaCameraResetTrigger signal={0} />)
    expect(animatedReset).not.toHaveBeenCalled()

    rerender(<SigmaCameraResetTrigger signal={1} />)
    expect(animatedReset).toHaveBeenCalledWith({ duration: 300 })

    animatedReset.mockImplementationOnce(() => {
      throw new Error("camera disposed")
    })
    expect(() => rerender(<SigmaCameraResetTrigger signal={2} />)).not.toThrow()
  })

  it("GraphLoader covers colorMode, foreshadowing status, PageRank sizing, edge labels, barnesHut, rAF tween, error catches, and active highlight replay", async () => {
    const refresh = vi.fn()
    let loadedGraph: Graph | null = null
    sigmaState.loadGraph.mockImplementation((g: unknown) => {
      loadedGraph = g as Graph
    })
    const sigmaObj = {
      getContainer: () => document.createElement("div"),
      refresh,
      getGraph: () => loadedGraph ?? new Graph(),
      getCamera: () => ({ animate: vi.fn() }),
    }
    sigmaState.sigmaImpl = sigmaObj

    // Use controlled rAF
    let nextRaf = 0
    const rafMap = new Map<number, (ts: number) => void>()
    const reqRaf = vi.fn((cb: (ts: number) => void) => {
      const id = ++nextRaf
      rafMap.set(id, cb)
      return id
    })
    const cancelRaf = vi.fn((id: number) => {
      rafMap.delete(id)
    })
    vi.stubGlobal("requestAnimationFrame", reqRaf)
    vi.stubGlobal("cancelAnimationFrame", cancelRaf)

    let resolveLayout!: (p: Record<string, { x: number; y: number }>) => void
    sigmaState.computeLayout.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLayout = resolve
        }),
    )

    const settled = vi.fn()
    const nodes: GraphNode[] = [
      makeNode({ id: "fo1", label: "断剑", type: "foreshadowing", linkCount: 3, community: 0 }),
      makeNode({ id: "fo2", label: "未知伏笔", type: "foreshadowing", linkCount: 1, community: 1 }),
      makeNode({ id: "n3", label: "路人", type: "character", linkCount: 2, community: 2 }),
    ]
    const edges: GraphEdge[] = [
      makeEdge({ source: "fo1", target: "fo2", weight: 2, relation: "ALLY_OF" }),
      makeEdge({ source: "fo2", target: "n3", weight: 1, relation: "CUSTOM_REL" }),
      makeEdge({ source: "fo1", target: "n3", weight: 1, relation: undefined }),
    ]

    // Mount HighlightManager first so sigmaHighlightRegistry has an active highlight when GraphLoader runs
    const { rerender, unmount } = render(
      <>
        <HighlightManager highlightedNodes={new Set(["fo1"])} pathEdgeKeys={new Set(["fo1->fo2"])} />
        <GraphLoader
          nodes={nodes}
          edges={edges}
          colorMode="type"
          novelMode={true}
          graphMode="foreshadowing"
          labelDisplayMode="all"
          edgeColorHex="#7f8ea3"
          edgeStrengthPercent={120}
          edgeLabelsAlwaysVisible={true}
          visualSettings={getGraphVisualSettings(3)}
          foreshadowingStatusMap={new Map([["断剑", "planted"], ["未知伏笔", "not-real"]])}
          layoutPreset="compact"
          pageRankScores={new Map([["fo1", 0.8], ["fo2", -0.2]])}
          scaleByPageRank={true}
          onLayoutSettled={settled}
        />
      </>,
    )

    expect(loadedGraph).not.toBeNull()
    const g1 = loadedGraph as unknown as Graph
    expect(g1.getNodeAttribute("fo1", "color")).toBe("#f59e0b")
    expect(g1.getEdgeAttribute("fo1->fo2", "label")).toBeTruthy()
    expect(g1.getEdgeAttribute("fo2->n3", "label")).toBe("CUSTOM_REL")
    expect(g1.getEdgeAttribute("fo1->n3", "label")).toBeUndefined()
    // Replayed highlight from sigmaHighlightRegistry
    expect(g1.getNodeAttribute("fo1", "insightHighlight")).toBe(true)
    expect(g1.getEdgeAttribute("fo1->fo2", "highlighted")).toBe(true)

    // Resolve layout and run tween frames, including errors on setNodeAttribute & refresh
    const origSetAttr = g1.setNodeAttribute.bind(g1)
    let failOnce = true
    vi.spyOn(g1, "setNodeAttribute").mockImplementation((node, attr, val) => {
      if (failOnce && node === "fo1") {
        failOnce = false
        throw new Error("attr fail")
      }
      return origSetAttr(node, attr, val)
    })
    refresh.mockImplementationOnce(() => {
      throw new Error("step refresh fail")
    })

    await act(async () => {
      resolveLayout({ fo1: { x: 10, y: 20 }, fo2: { x: 30, y: 40 } })
      await Promise.resolve()
    })
    expect(reqRaf).toHaveBeenCalledTimes(1)
    const firstStep = rafMap.get(1)
    expect(typeof firstStep).toBe("function")

    // Run mid-frame (t < 1)
    const baseNow = performance.now()
    act(() => {
      firstStep?.(baseNow + 50)
    })
    expect(reqRaf).toHaveBeenCalledTimes(2)

    // Cause settle setNodeAttribute + refresh throws on final frame (t >= 1)
    let failSettleCalls = 0
    vi.spyOn(g1, "setNodeAttribute").mockImplementation((node, attr, val) => {
      // step() calls setNodeAttribute twice per node (x, y); settle loop runs after t >= 1
      if (node === "fo1") {
        failSettleCalls += 1
        if (failSettleCalls >= 3) {
          throw new Error("settle attr fail")
        }
      }
      return origSetAttr(node, attr, val)
    })
    refresh.mockImplementationOnce(() => {})
    refresh.mockImplementationOnce(() => {
      throw new Error("settle refresh fail")
    })
    const secondStep = rafMap.get(2)
    act(() => {
      secondStep?.(baseNow + 1000)
    })
    expect(settled).toHaveBeenCalledTimes(1)

    // Rerender with community colorMode, same dataKey (skips layout), labelDisplayMode="focused", pathEdgeKeys-only highlight
    rerender(
      <>
        <HighlightManager highlightedNodes={new Set()} pathEdgeKeys={new Set(["fo1->fo2"])} />
        <GraphLoader
          nodes={nodes}
          edges={edges}
          colorMode="community"
          novelMode={false}
          graphMode="overview"
          labelDisplayMode="focused"
          edgeColorHex="#7f8ea3"
          edgeStrengthPercent={100}
          edgeLabelsAlwaysVisible={false}
          visualSettings={getGraphVisualSettings(3)}
          foreshadowingStatusMap={new Map()}
          layoutPreset="compact"
          scaleByPageRank={false}
          onLayoutSettled={settled}
        />
      </>,
    )
    expect(sigmaState.computeLayout).toHaveBeenCalledTimes(1)
    expect((loadedGraph as unknown as Graph).getNodeAttribute("fo1", "color")).toBeTruthy()

    // Large graph (>50 nodes) triggers barnesHutOptimize=true + unmount cancellation via cancelAnimationFrame
    const largeNodes = Array.from({ length: 52 }, (_, i) =>
      makeNode({ id: `ln${i}`, label: `N${i}`, linkCount: i % 5, community: i % 3 }),
    )
    sigmaState.computeLayout.mockImplementationOnce(() => Promise.resolve({ ln0: { x: 1, y: 2 } }))
    rerender(
      <GraphLoader
        nodes={largeNodes}
        edges={[{ source: "ln0", target: "ln1", weight: 1 }]}
        colorMode="type"
        novelMode={false}
        graphMode="overview"
        labelDisplayMode="all"
        edgeColorHex="#7f8ea3"
        edgeStrengthPercent={100}
        edgeLabelsAlwaysVisible={false}
        visualSettings={getGraphVisualSettings(52)}
        foreshadowingStatusMap={new Map()}
        layoutPreset="compact"
        onLayoutSettled={settled}
      />,
    )
    await act(async () => {
      await Promise.resolve()
    })
    const computeCalls = sigmaState.computeLayout.mock.calls
    const lastCallArg = computeCalls[computeCalls.length - 1]?.[0] as { barnesHutOptimize: boolean }
    expect(lastCallArg.barnesHutOptimize).toBe(true)

    const rafResults = reqRaf.mock.results
    const scheduledBeforeUnmount = rafResults[rafResults.length - 1]?.value as number
    const staleCb = rafMap.get(scheduledBeforeUnmount)
    unmount()
    expect(cancelRaf).toHaveBeenCalledWith(scheduledBeforeUnmount)
    // Calling stale callback after unmount is ignored
    staleCb?.(performance.now() + 999)
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it("GraphLoader covers setTimeout fallback, empty positions refresh error, stale computeLayout resolution, and non-numeric coords", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", undefined)
    vi.stubGlobal("performance", undefined)

    const refresh = vi.fn()
    let loadedGraph: Graph | null = null
    sigmaState.loadGraph.mockImplementation((g: unknown) => {
      loadedGraph = g as Graph
    })
    sigmaState.sigmaImpl = {
      getContainer: () => document.createElement("div"),
      refresh,
      getGraph: () => loadedGraph ?? new Graph(),
      getCamera: () => ({ animate: vi.fn() }),
    }

    // 1. Empty positions with refresh throwing
    refresh.mockImplementationOnce(() => {
      throw new Error("empty tween refresh fail")
    })
    const settledEmpty = vi.fn()
    sigmaState.computeLayout.mockResolvedValueOnce({})
    const view1 = render(
      <GraphLoader
        nodes={[makeNode({ id: "e1" }), makeNode({ id: "e2" })]}
        edges={[]}
        colorMode="type"
        novelMode={false}
        graphMode="overview"
        labelDisplayMode="all"
        edgeColorHex="#7f8ea3"
        edgeStrengthPercent={100}
        edgeLabelsAlwaysVisible={false}
        visualSettings={getGraphVisualSettings(2)}
        foreshadowingStatusMap={new Map()}
        layoutPreset="compact"
        onLayoutSettled={settledEmpty}
      />,
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(settledEmpty).toHaveBeenCalledTimes(1)
    view1.unmount()

    // 2. Non-numeric x/y coords + setTimeout tween cancellation on unmount
    let resolveDelayed!: (p: Record<string, { x: number; y: number }>) => void
    sigmaState.computeLayout.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelayed = resolve
        }),
    )
    const view2 = render(
      <GraphLoader
        nodes={[makeNode({ id: "t1" }), makeNode({ id: "t2" })]}
        edges={[{ source: "t1", target: "t2", weight: 1 }]}
        colorMode="type"
        novelMode={false}
        graphMode="overview"
        labelDisplayMode="all"
        edgeColorHex="#7f8ea3"
        edgeStrengthPercent={100}
        edgeLabelsAlwaysVisible={false}
        visualSettings={getGraphVisualSettings(2)}
        foreshadowingStatusMap={new Map()}
        layoutPreset="compact"
      />,
    )
    ;(loadedGraph as unknown as Graph).setNodeAttribute("t1", "x", "bad")
    ;(loadedGraph as unknown as Graph).setNodeAttribute("t1", "y", "bad")
    await act(async () => {
      resolveDelayed({ t1: { x: 10, y: 20 }, t2: { x: 30, y: 40 } })
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(20)
    })
    // Unmount mid-setTimeout tween -> triggers clearTimeout
    view2.unmount()

    // 3. Stale computeLayout resolves after unmount
    let resolveStale!: (p: Record<string, { x: number; y: number }>) => void
    sigmaState.computeLayout.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve
        }),
    )
    const staleSettled = vi.fn()
    const view3 = render(
      <GraphLoader
        nodes={[makeNode({ id: "s1" }), makeNode({ id: "s2" })]}
        edges={[]}
        colorMode="type"
        novelMode={false}
        graphMode="overview"
        labelDisplayMode="all"
        edgeColorHex="#7f8ea3"
        edgeStrengthPercent={100}
        edgeLabelsAlwaysVisible={false}
        visualSettings={getGraphVisualSettings(2)}
        foreshadowingStatusMap={new Map()}
        layoutPreset="compact"
        onLayoutSettled={staleSettled}
      />,
    )
    view3.unmount()
    await act(async () => {
      resolveStale({ s1: { x: 5, y: 5 } })
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(staleSettled).not.toHaveBeenCalled()
  })

  it("HighlightManager & CameraFocusController cover all edge cases and error catches", () => {
    const refresh = vi.fn()
    const animate = vi.fn()
    const graph = new Graph()
    graph.addNode("a", { x: 10, y: 20 })
    graph.addNode("b", { x: 30, y: 40 })
    graph.addNode("c", { x: 50, y: 60 })
    graph.addEdge("a", "b")
    graph.addEdge("b", "c")

    sigmaState.sigmaImpl = {
      getGraph: () => graph,
      refresh,
      getCamera: () => ({ animate }),
    }

    // HighlightManager: selectedNodeId + neighbors (including reverse pathEdgeKeys)
    const { rerender } = render(
      <HighlightManager highlightedNodes={new Set()} selectedNodeId="a" />,
    )
    expect(graph.getNodeAttribute("a", "insightHighlight")).toBe(true)
    expect(graph.getNodeAttribute("b", "insightHighlight")).toBe(true)
    expect(graph.getNodeAttribute("c", "dimmed")).toBe(true)

    // Clear highlight
    rerender(<HighlightManager highlightedNodes={new Set()} selectedNodeId={null} />)
    expect(graph.getNodeAttribute("a", "insightHighlight")).toBeUndefined()
    expect(graph.getNodeAttribute("c", "dimmed")).toBeUndefined()

    // Reverse path edge key (`target->source`)
    rerender(
      <HighlightManager
        highlightedNodes={new Set(["a", "b"])}
        selectedNodeId="a"
        pathEdgeKeys={new Set(["b->a"])}
      />,
    )
    expect(graph.getEdgeAttribute("a", "b", "highlighted")).toBe(true)
    expect(graph.getEdgeAttribute("b", "c", "dimmed")).toBe(true)

    // neighbors() throwing inside resolveHighlightSet
    const neighborsSpy = vi.spyOn(graph, "neighbors").mockImplementationOnce(() => {
      throw new Error("neighbors boom")
    })
    rerender(<HighlightManager highlightedNodes={new Set()} selectedNodeId="a" />)
    expect(neighborsSpy).toHaveBeenCalled()

    // non-Set highlightedNodes + refresh throwing
    refresh.mockImplementationOnce(() => {
      throw new Error("refresh boom")
    })
    rerender(<HighlightManager highlightedNodes={undefined as unknown as Set<string>} />)

    // Empty graph guard
    sigmaState.sigmaImpl = { getGraph: () => new Graph(), refresh, getCamera: () => ({ animate }) }
    refresh.mockClear()
    rerender(<HighlightManager highlightedNodes={new Set(["a"])} />)
    expect(refresh).not.toHaveBeenCalled()

    // getGraph throwing
    sigmaState.sigmaImpl = {
      getGraph: () => {
        throw new Error("no graph")
      },
      refresh,
      getCamera: () => ({ animate }),
    }
    expect(() => rerender(<HighlightManager highlightedNodes={new Set(["a"])} />)).not.toThrow()
    cleanup()

    // CameraFocusController
    sigmaState.sigmaImpl = { getGraph: () => graph, refresh, getCamera: () => ({ animate }) }
    const cam = render(<CameraFocusController targetNodeId={null} nonce={0} />)
    expect(animate).not.toHaveBeenCalled()

    cam.rerender(<CameraFocusController targetNodeId="missing" nonce={1} />)
    expect(animate).not.toHaveBeenCalled()

    graph.setNodeAttribute("a", "x", "bad")
    cam.rerender(<CameraFocusController targetNodeId="a" nonce={2} />)
    expect(animate).not.toHaveBeenCalled()
    graph.setNodeAttribute("a", "x", 10)

    // New request -> 400ms
    cam.rerender(<CameraFocusController targetNodeId="a" nonce={3} />)
    expect(animate).toHaveBeenLastCalledWith({ x: 10, y: 20, ratio: 0.25 }, { duration: 400 })

    // Same nonce, unchanged coords -> skip
    animate.mockClear()
    cam.rerender(<CameraFocusController targetNodeId="a" nonce={3} layoutSignal={1} />)
    expect(animate).not.toHaveBeenCalled()

    // Same nonce, moved coords -> 250ms
    graph.setNodeAttribute("a", "y", 99)
    cam.rerender(<CameraFocusController targetNodeId="a" nonce={3} layoutSignal={2} />)
    expect(animate).toHaveBeenLastCalledWith({ x: 10, y: 99, ratio: 0.25 }, { duration: 250 })

    // animate throws
    animate.mockImplementationOnce(() => {
      throw new Error("cam boom")
    })
    expect(() => cam.rerender(<CameraFocusController targetNodeId="a" nonce={4} />)).not.toThrow()

    // getGraph throws
    sigmaState.sigmaImpl = {
      getGraph: () => {
        throw new Error("graph disposed")
      },
      refresh,
      getCamera: () => ({ animate }),
    }
    expect(() => cam.rerender(<CameraFocusController targetNodeId="a" nonce={5} />)).not.toThrow()
  })

  it("EventHandler covers click, Ctrl/Meta click, doubleClick, drag/release, touch, rightClick (mouse/touch/empty), hover/leave", () => {
    const container = document.createElement("div")
    const graph = new Graph()
    graph.addNode("a", { x: 0, y: 0 })
    graph.addNode("b", { x: 10, y: 10 })
    graph.addNode("c", { x: 20, y: 20 })
    graph.addNode("d", { x: 30, y: 30 })
    graph.addEdge("a", "b")
    graph.addEdge("b", "d")
    graph.addEdge("b", "c")

    const refresh = vi.fn()
    const setSetting = vi.fn()
    sigmaState.sigmaImpl = {
      getContainer: () => container,
      getGraph: () => graph,
      viewportToGraph: (p: { x: number; y: number }) => p,
      refresh,
      setSetting,
    }

    const onNodeClick = vi.fn()
    const onNodeCtrlClick = vi.fn()
    const onNodeDoubleClick = vi.fn()
    const onNodeContextMenu = vi.fn()
    const onNodeHover = vi.fn()
    const onStageClick = vi.fn()

    render(
      <EventHandler
        onNodeClick={onNodeClick}
        onNodeCtrlClick={onNodeCtrlClick}
        onNodeDoubleClick={onNodeDoubleClick}
        onNodeContextMenu={onNodeContextMenu}
        onNodeHover={onNodeHover}
        onStageClick={onStageClick}
        highlightedNodes={new Set(["b"])}
      />,
    )

    // Normal click, Ctrl+click, Meta+click, doubleClick, stageClick
    fireSigmaHandler("clickNode", { node: "a", event: { original: { ctrlKey: false, metaKey: false } } })
    expect(onNodeClick).toHaveBeenCalledWith("a")

    fireSigmaHandler("clickNode", { node: "a", event: { original: { ctrlKey: true, metaKey: false } } })
    fireSigmaHandler("clickNode", { node: "b", event: { original: { ctrlKey: false, metaKey: true } } })
    expect(onNodeCtrlClick).toHaveBeenCalledTimes(2)

    fireSigmaHandler("doubleClickNode", { node: "a" })
    expect(onNodeDoubleClick).toHaveBeenCalledWith("a")

    fireSigmaHandler("clickStage", {})
    expect(onStageClick).toHaveBeenCalledTimes(1)

    // Right-click mouse, touch (touches), touch (changedTouches), touch (empty), stage
    fireSigmaHandler("rightClickNode", {
      node: "a",
      preventSigmaDefault: vi.fn(),
      event: { original: { clientX: 50, clientY: 60, preventDefault: vi.fn() } },
    })
    expect(onNodeContextMenu).toHaveBeenLastCalledWith("a", 50, 60)

    fireSigmaHandler("rightClickNode", {
      node: "a",
      preventSigmaDefault: vi.fn(),
      event: { original: { touches: [{ clientX: 11, clientY: 22 }], changedTouches: [], preventDefault: vi.fn() } },
    })
    expect(onNodeContextMenu).toHaveBeenLastCalledWith("a", 11, 22)

    fireSigmaHandler("rightClickNode", {
      node: "a",
      preventSigmaDefault: vi.fn(),
      event: { original: { touches: [], changedTouches: [{ clientX: 33, clientY: 44 }], preventDefault: vi.fn() } },
    })
    expect(onNodeContextMenu).toHaveBeenLastCalledWith("a", 33, 44)

    fireSigmaHandler("rightClickNode", {
      node: "a",
      preventSigmaDefault: vi.fn(),
      event: { original: { touches: [], changedTouches: [], preventDefault: vi.fn() } },
    })
    expect(onNodeContextMenu).toHaveBeenLastCalledWith("a", 0, 0)

    fireSigmaHandler("rightClickStage", {})
    expect(onNodeContextMenu).toHaveBeenLastCalledWith("", 0, 0)

    // Mousemove & mouseup when not dragging -> no-op
    fireSigmaHandler("mousemovebody", { x: 1, y: 2 })
    fireSigmaHandler("mouseup", {})

    // Right button downNode -> ignored
    fireSigmaHandler("downNode", {
      node: "a",
      preventSigmaDefault: vi.fn(),
      event: { original: { button: 2, preventDefault: vi.fn() } },
    })
    expect(container.style.cursor).not.toBe("grabbing")

    // Left button drag + hover leave skipped while dragging + drag suppresses click/doubleClick/clickStage
    fireSigmaHandler("downNode", {
      node: "a",
      preventSigmaDefault: vi.fn(),
      event: { original: { button: 0, preventDefault: vi.fn() } },
    })
    expect(container.style.cursor).toBe("grabbing")
    fireSigmaHandler("leaveNode", {})
    expect(onNodeHover).not.toHaveBeenCalled()

    fireSigmaHandler("mousemovebody", { x: 15, y: 25 })
    expect(graph.getNodeAttribute("a", "x")).toBe(15)
    fireSigmaHandler("clickNode", { node: "a" })
    expect(onNodeClick).toHaveBeenCalledTimes(1)

    fireSigmaHandler("touchmovebody", { touches: [{ x: 16, y: 26 }], previousTouches: [] })
    fireSigmaHandler("doubleClickNode", { node: "a" })
    expect(onNodeDoubleClick).toHaveBeenCalledTimes(1)

    fireSigmaHandler("touchmovebody", { touches: [], previousTouches: [{ x: 17, y: 27 }] })
    fireSigmaHandler("clickStage", {})
    expect(onStageClick).toHaveBeenCalledTimes(1)

    fireSigmaHandler("touchmovebody", { touches: [], previousTouches: [] })
    fireSigmaHandler("touchup", {})
    expect(container.style.cursor).toBe("default")

    // Drag a node then drop it from graph before move/release (guards !graph.hasNode)
    fireSigmaHandler("downNode", {
      node: "c",
      preventSigmaDefault: vi.fn(),
      event: { original: { button: 0, preventDefault: vi.fn() } },
    })
    graph.dropNode("c")
    fireSigmaHandler("mousemovebody", { x: 99, y: 99 })
    fireSigmaHandler("mouseup", {})

    // enterNode & leaveNode restore base highlight
    fireSigmaHandler("enterNode", { node: "a" })
    expect(onNodeHover).toHaveBeenCalledWith("a")
    expect(graph.getNodeAttribute("a", "hovering")).toBe(true)
    expect(graph.getEdgeAttribute("a", "b", "highlighted")).toBe(true)

    fireSigmaHandler("leaveNode", {})
    expect(onNodeHover).toHaveBeenLastCalledWith(null)
    expect(graph.getNodeAttribute("a", "hovering")).toBeUndefined()
    expect(graph.getNodeAttribute("b", "insightHighlight")).toBe(true)
  })
})

// ════════════════════════════════════════════════════════════════════
// 3. GraphView (graph-view.tsx)
// ════════════════════════════════════════════════════════════════════

describe("GraphView — full controller, workspace, workbench, context menu & edit coverage", () => {
  beforeEach(() => {
    resetMocks()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it("re-exports parseChapterNumber and renders empty state when no project or empty nodes", async () => {
    expect(parseChapterNumber({ label: "第12章", path: "/a.md" })).toBe(12)

    mocks.state.project = null
    const { rerender } = render(<GraphView />)
    expect(screen.getByTestId("mock-empty-state")).toBeTruthy()
    expect(captured.emptyState?.hasProject).toBe(false)
    ;(captured.emptyState?.onGoToSources as () => void)()
    expect(mocks.state.setActiveView).toHaveBeenCalledWith("sources")

    // With project but foreshadowing tracker rejects + empty graph
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.state.project = PROJECT
    mocks.buildWikiGraph.mockResolvedValue({ nodes: [], edges: [], communities: [] })
    mocks.loadForeshadowingTracker.mockRejectedValueOnce(new Error("tracker failed"))
    rerender(<GraphView />)
    await waitFor(() => {
      expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(1)
    })
    await waitFor(() => {
      expect(errSpy).toHaveBeenCalled()
    })
    expect(screen.getByTestId("mock-empty-state")).toBeTruthy()
  })

  it("cancels in-flight foreshadowing tracker resolve/reject cleanly on unmount", async () => {
    let resolveTracker!: (s: ForeshadowingStore) => void
    let rejectTracker!: (e: Error) => void
    mocks.state.project = PROJECT
    mocks.buildWikiGraph.mockResolvedValue(makeSampleGraph())
    mocks.loadForeshadowingTracker.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTracker = resolve
        }),
    )
    const view1 = render(<GraphView />)
    view1.unmount()
    await act(async () => {
      resolveTracker({ items: [], lastUpdated: "" } as ForeshadowingStore)
    })

    mocks.loadForeshadowingTracker.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectTracker = reject
        }),
    )
    const view2 = render(<GraphView />)
    view2.unmount()
    await act(async () => {
      rejectTracker(new Error("late failure"))
    })
  })

  it("exercises TopSearchBar, InteropBar, FrostedBar, FilterPanel, TimelineBar, CanvasStage, and RightWorkbench callbacks", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.state.project = PROJECT
    mocks.state.novelMode = true
    mocks.dashboardHiddenTypes = new Set(["secret"])
    const sample = makeSampleGraph()
    mocks.buildWikiGraph.mockResolvedValue(sample)
    mocks.readFile.mockResolvedValue("# 林烬\n正文")
    mocks.fileExists.mockResolvedValue(false)
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.writeFileAtomic.mockResolvedValue(undefined)

    const { rerender } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("mock-canvas-stage")).toBeTruthy()
    })

    // Timeline bar rendered because ch1/ch2 exist
    expect(screen.getByTestId("mock-timeline-bar")).toBeTruthy()
    act(() => {
      ;(captured.timelineBar?.onChangeMaxChapter as (n: number | null) => void)(1)
    })
    act(() => {
      ;(captured.timelineBar?.onChangeMaxChapter as (n: number | null) => void)(null)
    })

    // Filter pill opens filters
    expect(screen.getByTestId("mock-filter-pill")).toBeTruthy()
    act(() => {
      ;(captured.filterPill?.onOpen as () => void)()
    })
    expect(mocks.state.graphShowFilters).toBe(true)

    // Rerender with showFilters=true to render GraphInteractiveFilterPanel
    rerender(<GraphView />)
    expect(screen.getByTestId("mock-filter-panel")).toBeTruthy()
    act(() => {
      ;(captured.filterPanel?.onResetFilters as () => void)()
      ;(captured.filterPanel?.onClose as () => void)()
    })
    expect(mocks.state.graphShowFilters).toBe(false)

    // Rerender with showFilters=true & setGraphShowFilters=undefined (covers undefined onClose branch)
    mocks.state.graphShowFilters = true
    mocks.state.setGraphShowFilters = undefined
    rerender(<GraphView />)
    expect(captured.filterPanel?.onClose).toBeUndefined()
    mocks.state.graphShowFilters = false
    mocks.state.setGraphShowFilters = vi.fn()
    rerender(<GraphView />)

    // TopSearchBar callbacks
    act(() => {
      ;(captured.topSearchBar?.onEnableFocus as () => void)()
      ;(captured.topSearchBar?.onShowFullGraph as () => void)()
      ;(captured.topSearchBar?.onToggleRightPanel as () => void)()
      ;(captured.topSearchBar?.onSearchSelectNode as (id: string) => void)("n1")
    })
    await waitFor(() => {
      expect(mocks.readFile).toHaveBeenCalledWith("/proj/demo/wiki/characters/lin.md")
    })

    // handleSearchSelectNode readFile rejection catch path
    mocks.readFile.mockRejectedValueOnce(new Error("read failed"))
    act(() => {
      ;(captured.topSearchBar?.onSearchSelectNode as (id: string) => void)("n2")
    })
    await waitFor(() => {
      expect(errSpy).toHaveBeenCalled()
    })

    // InteropBar callbacks
    mocks.pickSave.mockResolvedValueOnce("/proj/demo/out.canvas")
    mocks.pickOpen.mockResolvedValueOnce(null)
    await act(async () => {
      ;(captured.interopBar?.onExportCanvas as () => void)()
      ;(captured.interopBar?.onToggleImport as () => void)()
      ;(captured.interopBar?.onPickImportFile as () => void)()
      ;(captured.interopBar?.onCancelImport as () => void)()
    })

    // FrostedBar callbacks (including expandSelectedNeighbors with target & toggle fullscreen fallback)
    act(() => {
      ;(captured.frostedBar?.onStepBack as () => void)()
      ;(captured.frostedBar?.onToggleBubbles as () => void)()
      ;(captured.frostedBar?.onExpandSelectedNeighbors as () => void)()
      ;(captured.frostedBar?.onToggleFullscreen as () => void)()
    })
    // Fullscreen fallback class when isFullscreen toggled without document.fullscreenElement
    expect(captured.frostedBar?.isFullscreen).toBe(true)
    act(() => {
      ;(captured.frostedBar?.onToggleFullscreen as () => void)()
    })

    // CanvasStage callbacks: node click, stage click, openNodeFileAndSwitchWiki (success & fail),
    // closeInspector, closeBatchScope, toggleLegendCollapsed, showAllTypes, toggleOrphan (on & off),
    // toggleType (add & remove), selectCommunity (active/inactive, with/without orphanHighlight & communityId)
    mocks.readFile.mockResolvedValueOnce("# 苏青\n内容")
    await act(async () => {
      ;(captured.stage?.onNodeClick as (id: string) => void)("n2")
      ;(captured.stage?.onOpenNodeFileAndSwitchWiki as (n: GraphNode) => void)(sample.nodes[1])
    })
    await waitFor(() => {
      expect(mocks.state.setActiveView).toHaveBeenCalledWith("wiki")
    })

    mocks.readFile.mockRejectedValueOnce(new Error("wiki open fail"))
    await act(async () => {
      ;(captured.stage?.onOpenNodeFileAndSwitchWiki as (n: GraphNode) => void)(sample.nodes[1])
    })
    await waitFor(() => {
      expect(errSpy).toHaveBeenCalled()
    })

    act(() => {
      ;(captured.stage?.onStageClick as () => void)()
      ;(captured.stage?.onCloseInspector as () => void)()
      ;(captured.stage?.onCloseBatchScope as () => void)()
      ;(captured.stage?.onToggleLegendCollapsed as () => void)()
      ;(captured.stage?.onToggleType as (type: string) => void)("character")
      ;(captured.stage?.onToggleType as (type: string) => void)("character")
      ;(captured.stage?.onShowAllTypes as () => void)()
      ;(captured.stage?.onToggleOrphan as () => void)()
    })
    expect(captured.stage?.orphanHighlight).toBe(true)
    act(() => {
      ;(captured.stage?.onSelectCommunity as (ids: string[], active: boolean, cid?: number) => void)(["n1"], false, 0)
    })
    expect(captured.stage?.orphanHighlight).toBe(false)
    act(() => {
      ;(captured.stage?.onSelectCommunity as (ids: string[], active: boolean, cid?: number) => void)(["n1"], true, 0)
      ;(captured.stage?.onSelectCommunity as (ids: string[], active: boolean, cid?: number) => void)(["n1"], false)
      ;(captured.stage?.onToggleOrphan as () => void)()
      ;(captured.stage?.onToggleOrphan as () => void)()
    })

    // RightWorkbench callbacks
    mocks.readFile.mockResolvedValueOnce("# 林烬")
    await act(async () => {
      ;(captured.rightWorkbench?.onSelectNode as (id: string) => void)("n1")
      ;(captured.rightWorkbench?.onOpenWiki as (p: string) => void)("/proj/demo/wiki/characters/lin.md")
      // non-existent path ignored
      ;(captured.rightWorkbench?.onOpenWiki as (p: string) => void)("/proj/demo/not-found.md")
    })
    mocks.readFile.mockRejectedValueOnce(new Error("wb wiki fail"))
    await act(async () => {
      ;(captured.rightWorkbench?.onOpenWiki as (p: string) => void)("/proj/demo/wiki/characters/lin.md")
    })

    act(() => {
      ;(captured.rightWorkbench?.onOpenConnectModal as () => void)()
      ;(captured.rightWorkbench?.onCloseConnectModal as () => void)()
      ;(captured.rightWorkbench?.onConnectedRelation as (info: { targetNode: GraphNode; alreadyExists: boolean }) => void)({
        targetNode: sample.nodes[1],
        alreadyExists: true,
      })
      ;(captured.rightWorkbench?.onConnectedRelation as (info: { targetNode: GraphNode; alreadyExists: boolean }) => void)({
        targetNode: sample.nodes[1],
        alreadyExists: false,
      })
      ;(captured.rightWorkbench?.onToggleShowBubbles as () => void)()
      ;(captured.rightWorkbench?.onToggleScaleByPageRank as () => void)()
      ;(captured.rightWorkbench?.onComputeShortestPath as () => void)()
      ;(captured.rightWorkbench?.onHighlightNodeIds as (ids: Set<string>) => void)(new Set(["n1"]))
      ;(captured.rightWorkbench?.onHideNode as (id: string) => void)("n2")
      ;(captured.rightWorkbench?.onCloseInspector as () => void)()
    })
    expect(mocks.toastInfo).toHaveBeenCalled()
    expect(mocks.toastSuccess).toHaveBeenCalled()
    await waitFor(() => {
      expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(2)
      expect(mocks.findSurprisingConnections).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId("mock-canvas-stage")).toBeTruthy()
    })

    // Non-novel mode + document displayMode (hides search/frosted/rightWorkbench)
    mocks.state.novelMode = false
    mocks.state.graphDisplayMode = "document"
    rerender(<GraphView />)
    expect(screen.queryByTestId("mock-frosted-bar")).toBeNull()
    expect(screen.queryByTestId("mock-right-workbench")).toBeNull()
  })

  it("exercises node editing (existing, new, read error, save success, save error, cancel) and profile page creation", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.state.project = PROJECT
    const sample = makeSampleGraph()
    mocks.buildWikiGraph.mockResolvedValue(sample)

    render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("mock-canvas-stage")).toBeTruthy()
    })

    // 1. handleEditNode when fileExists = true
    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.readFile.mockResolvedValueOnce("# 已有档案内容")
    await act(async () => {
      await (captured.stage?.onEditNode as (n: GraphNode) => Promise<void>)(sample.nodes[0])
    })
    expect(captured.stage?.editingContent).toBe("# 已有档案内容")

    // Update editing content + save success
    act(() => {
      ;(captured.stage?.onChangeEditingContent as (c: string) => void)("# 更新后内容")
    })
    mocks.createDirectory.mockResolvedValueOnce(undefined)
    mocks.writeFileAtomic.mockResolvedValueOnce(undefined)
    await act(async () => {
      ;(captured.stage?.onSaveNodeEdit as () => void)()
    })
    await waitFor(() => {
      expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(2)
      expect(mocks.findSurprisingConnections).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId("mock-canvas-stage")).toBeTruthy()
      expect(captured.stage?.editStatus).toBe("graph.savedRealProfile")
    })

    // Save failure path
    mocks.createDirectory.mockRejectedValueOnce(new Error("permission denied"))
    await act(async () => {
      ;(captured.stage?.onSaveNodeEdit as () => void)()
    })
    await waitFor(() => {
      expect(String(captured.stage?.editStatus)).toContain("permission denied")
    })

    // Cancel edit
    act(() => {
      ;(captured.stage?.onCancelNodeEdit as () => void)()
    })
    expect(captured.stage?.editingNode).toBeNull()

    // 2. handleEditNode when fileExists = false (uses generated page content)
    mocks.fileExists.mockResolvedValueOnce(false)
    await act(async () => {
      await (captured.stage?.onEditNode as (n: GraphNode) => Promise<void>)(sample.nodes[0])
    })
    expect(captured.stage?.editingContent).toBe("# 林烬\n\n默认档案")
    act(() => {
      ;(captured.stage?.onCancelNodeEdit as () => void)()
    })

    // 3. handleEditNode throws -> sets error (switches to empty/error view)
    mocks.fileExists.mockRejectedValueOnce(new Error("fs error"))
    await act(async () => {
      await (captured.stage?.onEditNode as (n: GraphNode) => Promise<void>)(sample.nodes[0])
    })
    await waitFor(() => {
      expect(screen.getByTestId("mock-empty-state")).toBeTruthy()
    })
    expect(String(captured.emptyState?.error ?? "")).toContain("fs error")
    errSpy.mockRestore()
  })

  it("renders GraphNodeContextMenu with >8 relations, unknown otherNode, unknown type, non-novel mode, and all 5 actions", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.state.project = PROJECT
    mocks.state.novelMode = true

    const hub = makeNode({ id: "hub", label: "核心角色", type: "character", path: "/proj/demo/wiki/hub.md", linkCount: 10 })
    const others = Array.from({ length: 9 }, (_, i) =>
      makeNode({ id: `o${i}`, label: `关联${i}`, type: "character", path: `/proj/demo/wiki/o${i}.md`, linkCount: 2 }),
    )
    const unknownTypeNode = makeNode({ id: "unk", label: "杂项", type: "weird-type", path: "/proj/demo/wiki/unk.md", linkCount: 0 })
    const edges: GraphEdge[] = [
      ...others.map((o, i) =>
        i % 2 === 0
          ? makeEdge({ source: "hub", target: o.id, weight: 3 })
          : makeEdge({ source: o.id, target: "hub", weight: 3 }),
      ),
      // dangling edge where otherNode is not in nodes -> fallback to otherId
      makeEdge({ source: "hub", target: "ghost-id", weight: 3 }),
    ]
    mocks.buildWikiGraph.mockResolvedValue({ nodes: [hub, ...others, unknownTypeNode], edges, communities: [] })

    const { container, rerender } = render(<GraphView />)
    await waitFor(() => {
      expect(screen.getByTestId("mock-canvas-stage")).toBeTruthy()
    })

    // Trigger context menu on container right-click (preventDefault)
    const stageHost = screen.getByTestId("mock-canvas-stage").parentElement as HTMLElement
    const ctxEvt = new MouseEvent("contextmenu", { bubbles: true, cancelable: true })
    stageHost.dispatchEvent(ctxEvt)
    expect(ctxEvt.defaultPrevented).toBe(true)

    // Open menu via stage onNodeContextMenu (10 edges -> shows "+2" overflow, both → and ←, and ghost-id)
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("hub", 120, 150)
    })
    expect(screen.getByText("+2")).toBeTruthy()
    expect(screen.getByText("跳到正文")).toBeTruthy()

    // Clicking inside menu stops propagation (menu stays open)
    const menuEl = screen.getByTestId("graph-jump-to-editor").parentElement as HTMLElement
    fireEvent.click(menuEl)
    expect(screen.getByTestId("graph-jump-to-editor")).toBeTruthy()

    // Action 1: jump to editor
    mocks.readFile.mockResolvedValueOnce("# 核心角色")
    fireEvent.click(screen.getByTestId("graph-jump-to-editor"))
    await waitFor(() => {
      expect(mocks.state.setActiveView).toHaveBeenCalledWith("wiki")
    })
    expect(screen.queryByTestId("graph-jump-to-editor")).toBeNull()

    // Action 2: open profile page — existing file
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("hub", 80, 90)
    })
    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.readFile.mockResolvedValueOnce("# 真实档案")
    fireEvent.click(screen.getByText("graph.editRealProfilePage"))
    await waitFor(() => {
      expect(mocks.state.setActiveView).toHaveBeenCalledWith("sources")
      expect(screen.queryByText("graph.editRealProfilePage")).toBeNull()
    })

    // Action 2b: open profile page — new file with dir
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("hub", 80, 90)
    })
    mocks.fileExists.mockResolvedValueOnce(false)
    mocks.createDirectory.mockResolvedValueOnce(undefined)
    mocks.writeFileAtomic.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByText("graph.editRealProfilePage"))
    await waitFor(() => {
      expect(mocks.writeFileAtomic).toHaveBeenCalled()
      expect(mocks.state.bumpDataVersion).toHaveBeenCalledTimes(1)
      expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(2)
      expect(mocks.findSurprisingConnections).toHaveBeenCalledTimes(2)
      expect(screen.queryByText("graph.editRealProfilePage")).toBeNull()
      expect(screen.getByTestId("mock-canvas-stage")).toBeTruthy()
    })

    // Action 2c: open profile page — flat path (no dir)
    mocks.buildEditableGraphNodePage.mockReturnValueOnce({
      path: "flat.md",
      pageId: "flat",
      title: "Flat",
      content: "# Flat",
    })
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("hub", 80, 90)
    })
    mocks.fileExists.mockResolvedValueOnce(false)
    mocks.writeFileAtomic.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByText("graph.editRealProfilePage"))
    await waitFor(() => {
      expect(mocks.writeFileAtomic).toHaveBeenCalledWith("flat.md", "# Flat")
      expect(mocks.state.bumpDataVersion).toHaveBeenCalledTimes(2)
      expect(mocks.buildWikiGraph).toHaveBeenCalledTimes(3)
      expect(mocks.findSurprisingConnections).toHaveBeenCalledTimes(3)
      expect(screen.queryByText("graph.editRealProfilePage")).toBeNull()
      expect(screen.getByTestId("mock-canvas-stage")).toBeTruthy()
    })

    // Action 3: set focus
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("hub", 80, 90)
    })
    await waitFor(() => {
      expect(screen.getByText("设为焦点")).toBeTruthy()
    })
    fireEvent.click(screen.getByText("设为焦点"))
    expect(screen.queryByText("设为焦点")).toBeNull()

    // Action 4: batch extract
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("hub", 80, 90)
    })
    fireEvent.click(screen.getByTestId("graph-batch-extract"))
    expect(captured.stage?.batchScope).toEqual({ chapter: null })

    // Action 5: hide node
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("hub", 80, 90)
    })
    fireEvent.click(screen.getByText("graph.hideThisNode"))
    expect(screen.queryByText("graph.hideThisNode")).toBeNull()

    // Node with 0 edges & unknown type in novelMode + close via empty nodeId + close via container click
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("unk", 50, 50)
    })
    expect(screen.getByText("杂项")).toBeTruthy()
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("", 0, 0)
    })
    expect(screen.queryByText("杂项")).toBeNull()

    // Open again and close via live host container click (re-query after bumpDataVersion remounts)
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("unk", 50, 50)
    })
    const liveStageHost = screen.getByTestId("mock-canvas-stage").parentElement as HTMLElement
    fireEvent.click(liveStageHost)
    expect(screen.queryByText("杂项")).toBeNull()

    // Non-novel mode context menu
    mocks.state.novelMode = false
    rerender(<GraphView />)
    act(() => {
      ;(captured.stage?.onNodeContextMenu as (id: string, x: number, y: number) => void)("o0", 50, 50)
    })
    expect(screen.getByText("关联0")).toBeTruthy()

    // Action 2d: open profile page throws error -> logs & sets error state
    mocks.fileExists.mockRejectedValueOnce(new Error("profile boom"))
    fireEvent.click(screen.getByText("graph.editRealProfilePage"))
    await waitFor(() => {
      expect(errSpy).toHaveBeenCalled()
      expect(screen.getByTestId("mock-empty-state")).toBeTruthy()
    })
    expect(container).toBeTruthy()
  })
})
