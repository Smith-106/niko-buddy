import { useEffect, useCallback, useRef } from "react"
import Graph from "graphology"
import { useLoadGraph, useRegisterEvents, useSigma } from "@react-sigma/core"
import type { MouseCoords, SigmaNodeEventPayload, TouchCoords } from "sigma/types"
import { useGraphLayoutWorker } from "@/components/graph/use-graph-layout-worker"
import { dedupeImportEdges, type GraphNode, type GraphEdge } from "@/lib/wiki-graph"
import { NOVEL_RELATION_LABELS } from "@/lib/novel/memory"
import { GRAPH_LAYOUT_ITERATIONS, GRAPH_LAYOUT_PRESETS, type GraphLayoutPresetKey, type GraphVisualTier } from "@/lib/graph-layout"
import { type GraphMode } from "@/lib/graph-mode"
import { COMMUNITY_COLORS, hexToRgba, initialGraphPosition, nodeColor, nodeSize, safeNodeLabel, shouldShowNodeLabel, type GraphLabelDisplayMode } from "@/lib/graph-style"
import { logger, toErrorMessage } from "@/lib/utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"

export { COMMUNITY_COLORS }

export type ColorMode = "type" | "community"

const FORESHADOWING_STATUS_FILL: Record<string, string> = {
  planted: "#f59e0b",
  advanced: "#3b82f6",
  resolved: "#22c55e",
  abandoned: "#6b7280",
}

// Cache computed node positions so re-renders don't re-layout
const positionCache = new Map<string, { x: number; y: number }>()

const EMPTY_HIGHLIGHT: Set<string> = new Set()

/** sigma 底层 graphology 图实例的类型别名（高亮工具函数与事件处理器共用）。 */
type GraphLike = ReturnType<ReturnType<typeof useSigma>["getGraph"]>
interface ActiveHighlightSnapshot {
  highlightedNodes: Set<string>
  selectedNodeId?: string | null
  pathEdgeKeys?: ReadonlySet<string>
}
// 按 sigma 实例缓存最新高亮快照，GraphLoader 重建图实例时直接重放，零额外 React 重渲染且无闪烁。
const sigmaHighlightRegistry = new WeakMap<object, ActiveHighlightSnapshot>()
let lastLayoutDataKey = ""
// 用户已拖拽节点：布局 Worker 回填时跳过，避免覆盖手工排布；Tween 动画中途被拖拽也立即停靠。
const draggedNodeIds = new Set<string>()

export function __resetGraphLayoutCachesForTests(): void {
  positionCache.clear()
  draggedNodeIds.clear()
  lastLayoutDataKey = ""
}

// #126.4: 切换项目时自动清空模块级布局缓存与拖拽记录，避免跨书串污染
registerProjectResetCallback("sigma-graph-layout-caches", () => {
  positionCache.clear()
  draggedNodeIds.clear()
  lastLayoutDataKey = ""
})

/**
 * 面板开合 / 拖拽 resize 时的防抖刷新：只调 sigma.refresh()，不 remount，
 * 相机位姿与拖拽/悬停态完整保留。容器尺寸变化由 Sigma 内部处理，
 * 此处防抖只是把高频 ResizeObserver 回调收敛为一次 refresh。
 * 非 Element 容器（测试替身）或缺 ResizeObserver 时静默跳过。
 */
export function SigmaResizeRefresher({ debounceMs = 120 }: { debounceMs?: number } = {}) {
  const sigma = useSigma()

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return
    let container: unknown
    try {
      container = sigma.getContainer()
    } catch (err) {
      logger.warn("SigmaGraphViews", "sigma.getContainer failed", { error: toErrorMessage(err) }); return
    }
    if (!(container instanceof Element)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new ResizeObserver(() => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        try {
          sigma.refresh()
        } catch (err) {
          // Sigma 未就绪时跳过本次刷新，下一次 resize 会再试
          logger.warn("SigmaGraphViews", "sigma.refresh on resize failed", { error: toErrorMessage(err) })
        }
      }, debounceMs)
    })
    observer.observe(container)
    return () => {
      if (timer !== undefined) clearTimeout(timer)
      observer.disconnect()
    }
  }, [sigma, debounceMs])

  return null
}

interface AnimateLayoutOptions {
  graph: Graph
  sigma: ReturnType<typeof useSigma>
  positions: Record<string, { x: number; y: number }>
  isActive: () => boolean
  onLayoutSettled?: () => void
}

function animateLayoutPositions({
  graph,
  sigma,
  positions,
  isActive,
  onLayoutSettled,
}: AnimateLayoutOptions): () => void {
  let cancelled = false
  let rafHandle: number | null = null
  const isTimerHandle = typeof requestAnimationFrame === "undefined"
  const cancel = () => {
    cancelled = true
    if (rafHandle === null) return
    if (isTimerHandle) clearTimeout(rafHandle)
    else if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafHandle)
    rafHandle = null
  }
  // 拖拽锁定：跳过用户已手工摆放的节点，保持其 positionCache/画面位置。
  const start = new Map<string, { x: number; y: number }>()
  graph.forEachNode((nodeId, attrs) => {
    if (draggedNodeIds.has(nodeId)) return
    const end = positions[nodeId]
    if (!end) return
    const sx = typeof attrs.x === "number" ? attrs.x : end.x
    const sy = typeof attrs.y === "number" ? attrs.y : end.y
    start.set(nodeId, { x: sx, y: sy })
  })
  if (start.size === 0) {
    try { sigma.refresh() } catch (err) { logger.warn("SigmaGraphViews", "sigma.refresh on empty tween failed", { error: toErrorMessage(err) }) }
    if (!cancelled && isActive()) onLayoutSettled?.()
    return cancel
  }
  // Tween 缓动：Worker 坐标分 350ms easeOutCubic 渐入，避免整图瞬间跳变。
  const DURATION_MS = 350
  const getNow = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now())
  const t0 = getNow()
  const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3)
  const rafFn: (cb: (t: number) => void) => number =
    typeof requestAnimationFrame !== "undefined"
      ? (cb) => requestAnimationFrame(cb)
      : ((cb: (t: number) => void) => setTimeout(() => cb(getNow()), 16) as unknown as number)
  const step = (now: number) => {
    if (cancelled || !isActive()) return
    const t = Math.min(1, (now - t0) / DURATION_MS)
    const k = easeOutCubic(t)
    start.forEach((s, nodeId) => {
      const end = positions[nodeId]
      if (!end || draggedNodeIds.has(nodeId)) return
      try {
        graph.setNodeAttribute(nodeId, "x", s.x + (end.x - s.x) * k)
        graph.setNodeAttribute(nodeId, "y", s.y + (end.y - s.y) * k)
      } catch (err) { logger.warn("SigmaGraphViews", "tween setNodeAttribute failed", { nodeId, error: toErrorMessage(err) }) }
    })
    try { sigma.refresh() } catch (err) { logger.warn("SigmaGraphViews", "tween step sigma.refresh failed", { error: toErrorMessage(err) }) }
    if (cancelled || !isActive()) return
    if (t < 1) {
      rafHandle = rafFn(step)
    } else {
      start.forEach((_, nodeId) => {
        const end = positions[nodeId]
        if (!end || draggedNodeIds.has(nodeId)) return
        try {
          graph.setNodeAttribute(nodeId, "x", end.x)
          graph.setNodeAttribute(nodeId, "y", end.y)
          positionCache.set(nodeId, { x: end.x, y: end.y })
        } catch (err) { logger.warn("SigmaGraphViews", "tween settle setNodeAttribute failed", { nodeId, error: toErrorMessage(err) }) }
      })
      try { sigma.refresh() } catch (err) { logger.warn("SigmaGraphViews", "tween settle sigma.refresh failed", { error: toErrorMessage(err) }) }
      // tween 结束：此刻节点坐标才是最终值，通知相机做一次校正。
      if (!cancelled && isActive()) onLayoutSettled?.()
    }
  }
  rafHandle = rafFn(step)
  return cancel
}

function buildGraphLayoutInput(
  nodes: GraphNode[],
  edges: GraphEdge[],
  maxLinks: number,
  visualSettings: GraphVisualTier,
  layoutPreset: GraphLayoutPresetKey,
) {
  return {
    nodes: nodes.map((n, index) => {
      const cached = positionCache.get(n.id)
      const initialPosition = initialGraphPosition(n, index, nodes.length)
      return {
        id: n.id,
        x: cached?.x ?? initialPosition.x,
        y: cached?.y ?? initialPosition.y,
        size: nodeSize(n.linkCount, maxLinks, visualSettings),
      }
    }),
    edges: edges.map((e) => ({ source: e.source, target: e.target, weight: e.weight })),
    iterations: GRAPH_LAYOUT_ITERATIONS,
    settings: GRAPH_LAYOUT_PRESETS[layoutPreset],
    barnesHutOptimize: nodes.length > 50,
  }
}

interface GraphVisualPopulateParams {
  graph: Graph
  isReusingGraph: boolean
  nodes: GraphNode[]
  edges: GraphEdge[]
  dedupedEdges: GraphEdge[]
  colorMode: ColorMode
  novelMode: boolean
  graphMode: GraphMode
  labelDisplayMode: GraphLabelDisplayMode
  edgeColorHex: string
  edgeStrengthPercent: number
  edgeLabelsAlwaysVisible: boolean
  visualSettings: GraphVisualTier
  foreshadowingStatusMap: Map<string, string>
  pageRankScores?: ReadonlyMap<string, number>
  scaleByPageRank: boolean
}

function resolveVisualNodeColor(
  node: GraphNode,
  colorMode: ColorMode,
  graphMode: GraphMode,
  foreshadowingStatusMap: Map<string, string>,
): string {
  if (graphMode === "foreshadowing" && node.type === "foreshadowing") {
    const status = foreshadowingStatusMap.get(node.label)
    if (status && FORESHADOWING_STATUS_FILL[status]) return FORESHADOWING_STATUS_FILL[status]
  }
  return colorMode === "community"
    ? COMMUNITY_COLORS[node.community % COMMUNITY_COLORS.length]
    : nodeColor(node.type)
}

function populateGraphVisualAttributes(p: GraphVisualPopulateParams): number {
  const maxLinks = Math.max(...p.nodes.map((n) => n.linkCount), 1)
  for (const [index, node] of p.nodes.entries()) {
    const cached = positionCache.get(node.id)
    const initialPosition = initialGraphPosition(node, index, p.nodes.length)
    const assignedColor = resolveVisualNodeColor(node, p.colorMode, p.graphMode, p.foreshadowingStatusMap)
    const prScore = p.scaleByPageRank ? p.pageRankScores?.get(node.id) : undefined
    const computedSize = prScore !== undefined
      ? p.visualSettings.baseNodeSize + Math.sqrt(Math.max(0, prScore)) * (p.visualSettings.maxNodeSize * 1.25 - p.visualSettings.baseNodeSize)
      : nodeSize(node.linkCount, maxLinks, p.visualSettings)
    const nextLabel = shouldShowNodeLabel(node, maxLinks, p.graphMode, p.labelDisplayMode) ? safeNodeLabel(node) : ""
    if (p.isReusingGraph && p.graph.hasNode(node.id)) {
      p.graph.setNodeAttribute(node.id, "size", computedSize)
      p.graph.setNodeAttribute(node.id, "color", assignedColor)
      p.graph.setNodeAttribute(node.id, "label", nextLabel)
      p.graph.setNodeAttribute(node.id, "nodeType", node.type)
      p.graph.setNodeAttribute(node.id, "nodePath", node.path)
      p.graph.setNodeAttribute(node.id, "community", node.community)
    } else {
      p.graph.addNode(node.id, {
        x: cached?.x ?? initialPosition.x,
        y: cached?.y ?? initialPosition.y,
        size: computedSize,
        color: assignedColor,
        label: nextLabel,
        nodeType: node.type,
        nodePath: node.path,
        community: node.community,
      })
    }
  }

  const maxWeight = Math.max(...p.edges.map((e) => e.weight), 1)
  for (const edge of p.dedupedEdges) {
    const edgeKey = `${edge.source}->${edge.target}`
    const normalizedWeight = edge.weight / maxWeight
    const strengthScale = p.edgeStrengthPercent / 100
    const size = (p.visualSettings.minEdgeSize + normalizedWeight * (p.visualSettings.maxEdgeSize - p.visualSettings.minEdgeSize)) * strengthScale
    const baseAlpha = p.visualSettings.minEdgeAlpha + normalizedWeight * (p.visualSettings.maxEdgeAlpha - p.visualSettings.minEdgeAlpha)
    const alpha = Math.max(0.08, Math.min(0.85, baseAlpha * strengthScale))
    const color = hexToRgba(p.edgeColorHex, alpha)
    const relationLabel = p.edgeLabelsAlwaysVisible && p.novelMode && edge.relation
      ? NOVEL_RELATION_LABELS[edge.relation as keyof typeof NOVEL_RELATION_LABELS] ?? edge.relation
      : undefined
    if (p.isReusingGraph && p.graph.hasEdge(edgeKey)) {
      p.graph.setEdgeAttribute(edgeKey, "color", color)
      p.graph.setEdgeAttribute(edgeKey, "size", size)
      p.graph.setEdgeAttribute(edgeKey, "weight", edge.weight)
      p.graph.setEdgeAttribute(edgeKey, "relation", edge.relation ?? "")
      p.graph.setEdgeAttribute(edgeKey, "label", relationLabel)
    } else {
      p.graph.addEdgeWithKey(edgeKey, edge.source, edge.target, {
        color, size, weight: edge.weight, relation: edge.relation ?? "", label: relationLabel, curvature: 0.25,
      })
    }
  }
  return maxLinks
}

function tryReuseLoadedGraph(
  sigma: ReturnType<typeof useSigma>,
  prevKey: string,
  nextKey: string,
  prevGraph: Graph | null,
): Graph | null {
  if (prevKey !== nextKey || !prevGraph) return null
  try {
    return sigma.getGraph() === prevGraph ? prevGraph : null
  } catch (err) {
    logger.warn("SigmaGraphViews", "GraphLoader reuse getGraph failed; rebuilding graph", { error: toErrorMessage(err) })
    return null
  }
}

export function GraphLoader({
  nodes,
  edges,
  colorMode,
  novelMode,
  graphMode,
  labelDisplayMode,
  edgeColorHex,
  edgeStrengthPercent,
  edgeLabelsAlwaysVisible,
  visualSettings,
  foreshadowingStatusMap,
  layoutPreset,
  pageRankScores,
  scaleByPageRank = false,
  onLayoutSettled,
}: {
  nodes: GraphNode[]
  edges: GraphEdge[]
  colorMode: ColorMode
  novelMode: boolean
  graphMode: GraphMode
  labelDisplayMode: GraphLabelDisplayMode
  edgeColorHex: string
  edgeStrengthPercent: number
  edgeLabelsAlwaysVisible: boolean
  visualSettings: GraphVisualTier
  foreshadowingStatusMap: Map<string, string>
  layoutPreset: GraphLayoutPresetKey
  /** PageRank 归一化得分表（[0..1]），启用 scaleByPageRank 时按核心度缩放节点尺寸 */
  pageRankScores?: ReadonlyMap<string, number>
  scaleByPageRank?: boolean
  /** 布局 tween 完全落定后回调（CameraFocusController 据此按最终坐标校正镜头）。 */
  onLayoutSettled?: () => void
}) {
  const loadGraph = useLoadGraph()
  const { computeLayout } = useGraphLayoutWorker()
  const sigma = useSigma()
  const lastTopologyKeyRef = useRef<string>("")
  const lastGraphRef = useRef<Graph | null>(null)

  useEffect(() => {
    const dedupedEdges = dedupeImportEdges(new Set(nodes.map((n) => n.id)), edges)
    const topologyKey =
      nodes.map((n) => n.id).sort().join(",") +
      "|" +
      dedupedEdges.map((edge) => `${edge.source}->${edge.target}`).sort().join(",")
    const dataKey = nodes.map((n) => `${n.id}:${n.community}:${n.linkCount}`).sort().join(",") + "|" + edges.map((edge) => `${edge.source}->${edge.target}:${edge.weight}`).sort().join(",") + `|preset:${layoutPreset}`
    const needsLayout = dataKey !== lastLayoutDataKey
    const existingGraph = tryReuseLoadedGraph(sigma, lastTopologyKeyRef.current, topologyKey, lastGraphRef.current)
    const graph = existingGraph ?? new Graph()
    const isReusingGraph = existingGraph !== null
    const maxLinks = populateGraphVisualAttributes({
      graph, isReusingGraph, nodes, edges, dedupedEdges, colorMode, novelMode, graphMode,
      labelDisplayMode, edgeColorHex, edgeStrengthPercent, edgeLabelsAlwaysVisible,
      visualSettings, foreshadowingStatusMap, pageRankScores, scaleByPageRank,
    })

    let disposed = false
    let cancelAnimation: (() => void) | undefined
    if (needsLayout && nodes.length > 1) {
      lastLayoutDataKey = dataKey
      const layoutInput = buildGraphLayoutInput(nodes, edges, maxLinks, visualSettings, layoutPreset)
      void computeLayout(layoutInput).then((positions) => {
        if (disposed || lastLayoutDataKey !== dataKey) return
        cancelAnimation = animateLayoutPositions({
          graph, sigma, positions, isActive: () => !disposed && lastLayoutDataKey === dataKey, onLayoutSettled,
        })
      })
    }

    const activeHighlight = sigmaHighlightRegistry.get(sigma)
    if (activeHighlight) {
      const targetSet = resolveHighlightSet(
        graph, activeHighlight.highlightedNodes, activeHighlight.selectedNodeId, activeHighlight.pathEdgeKeys,
      )
      if (targetSet.size > 0 || (activeHighlight.pathEdgeKeys && activeHighlight.pathEdgeKeys.size > 0)) {
        applyHighlightState(graph, targetSet, activeHighlight.pathEdgeKeys)
      }
    }

    lastTopologyKeyRef.current = topologyKey
    lastGraphRef.current = graph
    if (isReusingGraph) {
      try {
        sigma.refresh()
      } catch (err) {
        logger.warn("SigmaGraphViews", "GraphLoader in-place refresh failed; reloading graph", { error: toErrorMessage(err) })
        loadGraph(graph)
      }
    } else {
      loadGraph(graph)
    }
    return () => {
      disposed = true
      cancelAnimation?.()
    }
  }, [loadGraph, computeLayout, sigma, nodes, edges, colorMode, novelMode, graphMode, labelDisplayMode, edgeColorHex, edgeStrengthPercent, edgeLabelsAlwaysVisible, visualSettings, foreshadowingStatusMap, layoutPreset, pageRankScores, scaleByPageRank, onLayoutSettled])

  return null
}

/**
 * 计算高亮基准集合：选中节点 + 其 1 度邻居优先；否则回落到批量高亮集合。
 * 纯函数，供 HighlightManager（effect）与 EventHandler（hover 恢复）共用，避免两处逻辑漂移。
 */
function resolveHighlightSet(
  graph: GraphLike,
  highlightedNodes: Set<string>,
  selectedNodeId?: string | null,
  pathEdgeKeys?: ReadonlySet<string>,
): Set<string> {
  // 最短路径激活时优先保持完整路径节点高亮，避免检查端节点时压暗中间跳节点。
  if (pathEdgeKeys && pathEdgeKeys.size > 0 && highlightedNodes instanceof Set && highlightedNodes.size > 0) {
    return highlightedNodes
  }
  if (selectedNodeId && graph.hasNode(selectedNodeId)) {
    const selectionSet = new Set<string>([selectedNodeId])
    try {
      for (const neighbor of graph.neighbors(selectedNodeId)) selectionSet.add(neighbor)
    } catch (err) {
      logger.warn("SigmaGraphViews", "resolveHighlightSet neighbors failed", { selectedNodeId, error: toErrorMessage(err) })
    }
    return selectionSet
  }
  return highlightedNodes instanceof Set ? highlightedNodes : new Set<string>()
}

/**
 * 把高亮基准态写入 graphology 属性。hover 结束时 EventHandler 会同步重放本函数，
 * 因此这里必须是纯属性写入（不依赖 React state，不触发重渲染）。
 */
function applyHighlightState(
  graph: GraphLike,
  highlighted: Set<string>,
  pathEdgeKeys?: ReadonlySet<string>,
): void {
  const hasPathEdges = Boolean(pathEdgeKeys && pathEdgeKeys.size > 0)
  if (highlighted.size === 0 && !hasPathEdges) {
    graph.forEachNode((n) => {
      if (!graph.hasNode(n)) return
      graph.removeNodeAttribute(n, "insightHighlight")
      graph.removeNodeAttribute(n, "dimmed")
    })
    graph.forEachEdge((e) => {
      if (!graph.hasEdge(e)) return
      graph.removeEdgeAttribute(e, "dimmed")
      graph.removeEdgeAttribute(e, "highlighted")
    })
    return
  }
  const visibleHighlighted = new Set<string>()
  graph.forEachNode((n) => {
    if (highlighted.has(n)) visibleHighlighted.add(n)
  })
  if (highlighted.size > 0) {
    graph.forEachNode((n) => {
      if (!graph.hasNode(n)) return
      if (visibleHighlighted.has(n)) {
        graph.setNodeAttribute(n, "insightHighlight", true)
        graph.removeNodeAttribute(n, "dimmed")
      } else {
        graph.setNodeAttribute(n, "dimmed", true)
        graph.removeNodeAttribute(n, "insightHighlight")
      }
    })
  }
  graph.forEachEdge((e, _attrs, source, target) => {
    if (!graph.hasEdge(e)) return
    const isHighlightedEdge = hasPathEdges
      ? Boolean(pathEdgeKeys?.has(`${source}->${target}`) || pathEdgeKeys?.has(`${target}->${source}`))
      : visibleHighlighted.has(source) && visibleHighlighted.has(target)
    if (isHighlightedEdge) {
      graph.setEdgeAttribute(e, "highlighted", true)
      graph.removeEdgeAttribute(e, "dimmed")
    } else {
      graph.setEdgeAttribute(e, "dimmed", true)
      graph.removeEdgeAttribute(e, "highlighted")
    }
  })
}

/** 触发相机重置居中的轻量控制器（供磨砂顶部栏 Recenter 按钮调用）。 */
export function SigmaCameraResetTrigger({ signal }: { signal: number }) {
  const sigma = useSigma()
  const prevSignalRef = useRef(signal)
  useEffect(() => {
    if (signal === prevSignalRef.current) return
    prevSignalRef.current = signal
    try {
      void sigma.getCamera().animatedReset({ duration: 300 })
    } catch (err) {
      logger.warn("SigmaGraphViews", "SigmaCameraResetTrigger animatedReset failed", { error: toErrorMessage(err) })
    }
  }, [signal, sigma])
  return null
}

export function HighlightManager({
  highlightedNodes,
  selectedNodeId,
  pathEdgeKeys,
}: {
  highlightedNodes: Set<string>
  selectedNodeId?: string | null
  pathEdgeKeys?: ReadonlySet<string>
}) {
  const sigma = useSigma()
  // P0-1 三重加固：mounted 守卫 + 世代令牌（stale 闭包 refresh 直接丢弃，fail-closed）。
  const mountedRef = useRef(true)
  const genRef = useRef(0)

  sigmaHighlightRegistry.set(sigma, { highlightedNodes, selectedNodeId, pathEdgeKeys })

  useEffect(() => {
    mountedRef.current = true
    ++genRef.current
    let graph: GraphLike
    try {
      graph = sigma.getGraph()
    } catch (err) {
      logger.warn("SigmaGraphViews", "HighlightManager getGraph failed", { error: toErrorMessage(err) }); return
    }
    // 空图守卫：无节点时高亮 mutation 与 refresh 均为无用功，直接返回。
    if (graph.order === 0) return
    applyHighlightState(
      graph,
      resolveHighlightSet(graph, highlightedNodes, selectedNodeId, pathEdgeKeys),
      pathEdgeKeys,
    )
    // 世代令牌 + unmount 双检：任一失配说明本闭包已过期，丢弃 refresh（#37 根因：kill 后 stale 刷）。
    try {
      sigma.refresh()
    } catch (err) {
      logger.warn("SigmaGraphViews", "HighlightManager sigma.refresh failed", { error: toErrorMessage(err) })
    }
    return () => {
      mountedRef.current = false
    }
  }, [sigma, highlightedNodes, selectedNodeId, pathEdgeKeys])

  useEffect(() => () => {
    sigmaHighlightRegistry.delete(sigma)
  }, [sigma])

  return null
}

/**
 * 摄像机飞入控制器：targetNodeId 变化时平滑定位到该节点并适度缩放。
 * 仅由搜索定位与关系跳转驱动（普通画布点击不应移动镜头）。
 *
 * 焦点模式/首次装载时节点先用 initialGraphPosition 占位，布局 worker 会在 tween 期间
 * 改写真实坐标，因此这里在动画后再校正一次，避免“飞到旧坐标、节点随后跑开”。
 */
export function CameraFocusController({
  targetNodeId,
  nonce,
  ratio = 0.25,
  layoutSignal = 0,
}: {
  targetNodeId: string | null
  nonce: number
  ratio?: number
  /** GraphLoader 布局 tween 落定后递增；变化时按最终坐标校正一次。 */
  layoutSignal?: number
}) {
  const sigma = useSigma()
  const lastNonceRef = useRef<number | null>(null)
  const lastAnimatedRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    if (!targetNodeId) return
    let graph: GraphLike
    try {
      graph = sigma.getGraph()
    } catch (err) {
      logger.warn("SigmaGraphViews", "CameraFocusController getGraph failed", { error: toErrorMessage(err) }); return
    }
    if (!graph.hasNode(targetNodeId)) return
    const attrs = graph.getNodeAttributes(targetNodeId) as { x?: number; y?: number }
    if (typeof attrs.x !== "number" || typeof attrs.y !== "number") return
    const position = { x: attrs.x, y: attrs.y }

    // 新一次飞入请求（nonce 变化）必定执行；仅布局信号变化时，坐标没动就不必重飞。
    const isNewRequest = lastNonceRef.current !== nonce
    const last = lastAnimatedRef.current
    const moved = !last || Math.abs(position.x - last.x) > 1e-3 || Math.abs(position.y - last.y) > 1e-3
    if (!isNewRequest && !moved) return

    lastNonceRef.current = nonce
    lastAnimatedRef.current = position
    try {
      void sigma.getCamera().animate({ x: position.x, y: position.y, ratio }, { duration: isNewRequest ? 400 : 250 })
    } catch (err) {
      logger.warn("SigmaGraphViews", "CameraFocusController animate failed", { targetNodeId, error: toErrorMessage(err) })
    }
  }, [sigma, targetNodeId, nonce, ratio, layoutSignal])

  return null
}

function applyEnterNodeHoverState(graph: GraphLike, node: string): void {
  graph.setNodeAttribute(node, "hovering", true)
  const neighbors = new Set(graph.neighbors(node))
  neighbors.add(node)
  graph.forEachNode((n) => {
    if (neighbors.has(n)) {
      graph.removeNodeAttribute(n, "dimmed")
    } else {
      graph.setNodeAttribute(n, "dimmed", true)
    }
  })
  graph.forEachEdge((e, _attrs, source, target) => {
    if (source !== node && target !== node) {
      graph.setEdgeAttribute(e, "dimmed", true)
    } else {
      graph.setEdgeAttribute(e, "highlighted", true)
    }
  })
}

type SigmaReducerFn = (key: string, attrs: Record<string, unknown>) => Record<string, unknown>
interface HoverReducerOverlay {
  active: boolean
  baseNodeReducer: SigmaReducerFn | null
  baseEdgeReducer: SigmaReducerFn | null
}

function tryInstallHoverReducers(
  sigma: ReturnType<typeof useSigma>,
  node: string,
  hoveredStateRef: React.MutableRefObject<{ node: string; neighbors: Set<string> } | null>,
  overlayRef: React.MutableRefObject<HoverReducerOverlay>,
): boolean {
  const getSettingFn = (sigma as unknown as { getSetting?: (k: string) => unknown }).getSetting
  const setSettingFn = (sigma as unknown as { setSetting?: (k: string, v: unknown) => void }).setSetting
  if (typeof getSettingFn !== "function" || typeof setSettingFn !== "function") return false
  const graph = sigma.getGraph()
  const neighbors = new Set<string>(graph.hasNode(node) ? graph.neighbors(node) : [])
  neighbors.add(node)
  hoveredStateRef.current = { node, neighbors }
  if (!overlayRef.current.active) {
    const baseNode = (getSettingFn.call(sigma, "nodeReducer") as SigmaReducerFn | undefined) ?? null
    const baseEdge = (getSettingFn.call(sigma, "edgeReducer") as SigmaReducerFn | undefined) ?? null
    overlayRef.current = { active: true, baseNodeReducer: baseNode, baseEdgeReducer: baseEdge }
    setSettingFn.call(sigma, "nodeReducer", (n: string, attrs: Record<string, unknown>) => {
      const hover = hoveredStateRef.current
      const nextAttrs = hover
        ? { ...attrs, hovering: n === hover.node ? true : undefined, dimmed: hover.neighbors.has(n) ? undefined : true }
        : attrs
      return baseNode ? baseNode(n, nextAttrs) : nextAttrs
    })
    setSettingFn.call(sigma, "edgeReducer", (e: string, attrs: Record<string, unknown>) => {
      const hover = hoveredStateRef.current
      let nextAttrs = attrs
      if (hover) {
        const g = sigma.getGraph()
        const isAdjacent = g.hasEdge(e) && (g.source(e) === hover.node || g.target(e) === hover.node)
        nextAttrs = isAdjacent
          ? { ...attrs, highlighted: true, dimmed: undefined }
          : { ...attrs, dimmed: true, highlighted: undefined }
      }
      return baseEdge ? baseEdge(e, nextAttrs) : nextAttrs
    })
  }
  return true
}

function restoreHoverReducers(
  sigma: ReturnType<typeof useSigma>,
  overlayRef: React.MutableRefObject<HoverReducerOverlay>,
): void {
  const overlay = overlayRef.current
  if (!overlay.active) return
  overlay.active = false
  const setSettingFn = (sigma as unknown as { setSetting?: (k: string, v: unknown) => void }).setSetting
  if (typeof setSettingFn === "function") {
    setSettingFn.call(sigma, "nodeReducer", overlay.baseNodeReducer)
    setSettingFn.call(sigma, "edgeReducer", overlay.baseEdgeReducer)
  }
  overlay.baseNodeReducer = null
  overlay.baseEdgeReducer = null
}

export function EventHandler({
  onNodeClick,
  onNodeCtrlClick,
  onNodeDoubleClick,
  onNodeContextMenu,
  onNodeHover,
  onStageClick,
  highlightedNodes,
  selectedNodeId,
  pathEdgeKeys,
}: {
  onNodeClick: (nodeId: string) => void
  /** Ctrl/Cmd+点击节点用于多选对比与路径探查（nmem 交互） */
  onNodeCtrlClick?: (nodeId: string) => void
  onNodeDoubleClick: (nodeId: string) => void
  onNodeContextMenu: (nodeId: string, x: number, y: number) => void
  /** 悬停节点变化回调（驱动 nmem 悬浮微卡） */
  onNodeHover?: (nodeId: string | null) => void
  onStageClick?: () => void
  /** 批量高亮集合（图例社区/孤立节点）：hover 结束时用于同步恢复基准态。 */
  highlightedNodes?: Set<string>
  /** 当前选中节点：非空时 hover 结束恢复到“选中 + 1 度邻居”基准态。 */
  selectedNodeId?: string | null
  /** 最短路径边集合：hover 结束时与 HighlightManager 一致恢复路径边高亮。 */
  pathEdgeKeys?: ReadonlySet<string>
}) {
  const registerEvents = useRegisterEvents()
  const sigma = useSigma()
  const draggedNodeRef = useRef<string | null>(null)
  const draggedMovedRef = useRef(false)
  const hoveredStateRef = useRef<{ node: string; neighbors: Set<string> } | null>(null)
  const reducerOverlayRef = useRef<HoverReducerOverlay>({ active: false, baseNodeReducer: null, baseEdgeReducer: null })
  const baseHighlight = highlightedNodes instanceof Set ? highlightedNodes : EMPTY_HIGHLIGHT

  useEffect(() => () => {
    hoveredStateRef.current = null
    restoreHoverReducers(sigma, reducerOverlayRef)
  }, [sigma])

  const moveDraggedNode = useCallback((coordinates: MouseCoords | { x: number; y: number }) => {
    const node = draggedNodeRef.current
    if (!node) return
    const graph = sigma.getGraph()
    if (!graph.hasNode(node)) return
    const nextPosition = sigma.viewportToGraph({ x: coordinates.x, y: coordinates.y })
    graph.setNodeAttribute(node, "x", nextPosition.x)
    graph.setNodeAttribute(node, "y", nextPosition.y)
    graph.setNodeAttribute(node, "dragging", true)
    positionCache.set(node, nextPosition)
    draggedNodeIds.add(node)
    draggedMovedRef.current = true
    sigma.refresh()
  }, [sigma])

  const releaseDraggedNode = useCallback(() => {
    const node = draggedNodeRef.current
    if (!node) return
    const graph = sigma.getGraph()
    if (graph.hasNode(node)) graph.removeNodeAttribute(node, "dragging")
    draggedNodeRef.current = null
    draggedMovedRef.current = false
    sigma.setSetting("enableCameraPanning", true)
    sigma.getContainer().style.cursor = "default"
    sigma.refresh()
  }, [sigma])

  useEffect(() => {
    registerEvents({
      clickNode: (payload: SigmaNodeEventPayload) => {
        if (draggedMovedRef.current) { draggedMovedRef.current = false; return }
        const rawEvent = payload?.event?.original as MouseEvent | undefined
        if (onNodeCtrlClick && rawEvent && (rawEvent.ctrlKey || rawEvent.metaKey)) { onNodeCtrlClick(payload.node); return }
        onNodeClick(payload.node)
      },
      doubleClickNode: ({ node }) => {
        if (draggedMovedRef.current) { draggedMovedRef.current = false; return }
        onNodeDoubleClick(node)
      },
      downNode: (payload: SigmaNodeEventPayload) => {
        if ((payload.event.original as MouseEvent).button !== 0) return
        const node = nodeIdFromPayload(payload)
        payload.preventSigmaDefault()
        payload.event.original.preventDefault()
        draggedNodeRef.current = node
        draggedMovedRef.current = false
        sigma.getGraph().setNodeAttribute(node, "dragging", true)
        sigma.setSetting("enableCameraPanning", false)
        sigma.getContainer().style.cursor = "grabbing"
      },
      mousemovebody: (coordinates: MouseCoords) => moveDraggedNode(coordinates),
      mouseup: releaseDraggedNode,
      touchmovebody: (coordinates: TouchCoords) => {
        const touch = coordinates.touches[0] ?? coordinates.previousTouches[0]
        if (touch) moveDraggedNode(touch)
      },
      touchup: releaseDraggedNode,
      rightClickNode: (payload: SigmaNodeEventPayload) => {
        payload.preventSigmaDefault()
        payload.event.original.preventDefault()
        const point = clientPointFromEvent(payload.event.original)
        onNodeContextMenu(nodeIdFromPayload(payload), point.x, point.y)
      },
      rightClickStage: () => onNodeContextMenu("", 0, 0),
      clickStage: () => {
        if (draggedMovedRef.current) { draggedMovedRef.current = false; return }
        onStageClick?.()
      },
      enterNode: ({ node }) => {
        sigma.getContainer().style.cursor = "pointer"
        if (!tryInstallHoverReducers(sigma, node, hoveredStateRef, reducerOverlayRef)) {
          applyEnterNodeHoverState(sigma.getGraph(), node)
        }
        sigma.refresh()
        onNodeHover?.(node)
      },
      leaveNode: () => {
        if (draggedNodeRef.current) return
        onNodeHover?.(null)
        sigma.getContainer().style.cursor = "default"
        if (reducerOverlayRef.current.active) {
          hoveredStateRef.current = null
          restoreHoverReducers(sigma, reducerOverlayRef)
          sigma.refresh()
          return
        }
        const graph = sigma.getGraph()
        graph.forEachNode((n) => { graph.removeNodeAttribute(n, "hovering") })
        applyHighlightState(graph, resolveHighlightSet(graph, baseHighlight, selectedNodeId, pathEdgeKeys), pathEdgeKeys)
        sigma.refresh()
      },
    })
  }, [registerEvents, sigma, onNodeClick, onNodeCtrlClick, onNodeDoubleClick, onNodeContextMenu, onNodeHover, moveDraggedNode, releaseDraggedNode, onStageClick, baseHighlight, selectedNodeId, pathEdgeKeys])

  return null
}

function nodeIdFromPayload(payload: SigmaNodeEventPayload): string {
  return payload.node
}

function clientPointFromEvent(event: MouseEvent | TouchEvent): { x: number; y: number } {
  if ("clientX" in event) return { x: event.clientX, y: event.clientY }
  const touch = event.touches[0] ?? event.changedTouches[0]
  return { x: touch?.clientX ?? 0, y: touch?.clientY ?? 0 }
}
