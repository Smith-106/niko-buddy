import { useMemo, useRef } from "react"
import type { Settings } from "sigma/settings"
import { EdgeArrowProgram, EdgeClampedProgram, EdgeLineProgram } from "sigma/rendering"
import EdgeCurveProgram from "@sigma/edge-curve"
import { useWikiStore } from "@/stores/wiki-store"
import { dedupeImportEdges, type GraphEdge, type GraphNode } from "@/lib/wiki-graph"
import { applyGraphFilters, type GraphFilterState } from "@/lib/graph-filters"
import { buildGraphMindMap } from "@/lib/graph-readable"
import { NOVEL_RELATION_LABELS, type ForeshadowingStore } from "@/lib/novel/memory"
import { getGraphVisualSettings } from "@/lib/graph-layout"
import { GRAPH_MODE_PRESETS, type GraphMode } from "@/lib/graph-mode"
import { extractNeighborhood, pickDefaultFocus } from "@/lib/graph-neighborhood"
import {
  edgeTypeForStyle,
  getSigmaThemeColors,
  mixColor,
  shouldRenderEdgeLabels,
  type GraphEdgeStyle,
  type GraphLabelDisplayMode,
  type SigmaThemeColors,
} from "@/lib/graph-style"
import { isSystemDark } from "@/lib/theme-utils"
import type { ColorMode } from "./sigma-graph-views"

export type GraphDisplayMode = "graph" | "document" | "mindmap"

/** 焦点邻域模式自动开启的节点数阈值：小图保持全图，大图默认只看焦点邻域 */
export const FOCUS_AUTO_THRESHOLD = 120

export const BASE_NODE_TYPE_KEYS = [
  "entity", "source", "query", "synthesis", "overview", "comparison", "other",
] as const

export const NOVEL_NODE_TYPE_KEYS = [
  "character", "location", "organization", "item", "event", "chapter",
  "outline", "foreshadowing", "secret", "conflict", "timeline-point", "canon-rule",
] as const

/** 章节号解析：支撑时间轴过滤（第12章/第12回/ch12/012-xxx.md），无编号返回 null。 */
export function parseChapterNumber(node: Pick<GraphNode, "label" | "path">): number | null {
  const text = `${node.label} ${node.path}`
  const cn = text.match(/第\s*(\d+)\s*[章节回话]/)
  if (cn) return Number(cn[1])
  const en = text.match(/(?:ch(?:apter)?|c)[-_ ]?(\d+)/i)
  if (en) return Number(en[1])
  const file = node.path.split(/[/\\]/).pop() ?? ""
  const num = file.match(/^(\d+)[-_ ]/)
  if (num) return Number(num[1])
  return null
}

/** 聚合 GraphView 的 20 个细粒度 wiki-store selector 与主题色引用 */
export function useGraphStoreBindings() {
  const novelMode = useWikiStore((s) => s.novelMode)
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileContent = useWikiStore((s) => s.setFileContent)
  const setPendingEditorHighlight = useWikiStore((s) => s.setPendingEditorHighlight)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const colorMode = useWikiStore((s) => s.graphColorMode) as ColorMode
  const setColorMode = useWikiStore((s) => s.setGraphColorMode)
  const displayMode = useWikiStore((s) => s.graphDisplayMode) as GraphDisplayMode
  const graphMode = useWikiStore((s) => s.graphMode) as GraphMode
  const labelDisplayMode = useWikiStore((s) => s.graphLabelDisplayMode) as GraphLabelDisplayMode
  const edgeColorHex = useWikiStore((s) => s.graphEdgeColorHex)
  const edgeStrengthPercent = useWikiStore((s) => s.graphEdgeStrengthPercent)
  const edgeStyle = useWikiStore((s) => s.graphEdgeStyle) as GraphEdgeStyle
  const edgeLabelsAlwaysVisible = useWikiStore((s) => s.graphEdgeLabelsAlwaysVisible)
  const appTheme = useWikiStore((s) => s.theme)
  const showFilters = useWikiStore((s) => s.graphShowFilters)
  const setShowFilters = useWikiStore((s) => s.setGraphShowFilters)
  const setGraphStats = useWikiStore((s) => s.setGraphStats)
  const setRefreshGraph = useWikiStore((s) => s.setRefreshGraph)

  const isDarkTheme =
    appTheme === "dark" || appTheme === "deep-blue" || (appTheme === "system" && isSystemDark())
  const themeColorsRef = useRef<SigmaThemeColors>(getSigmaThemeColors(isDarkTheme))

  return {
    novelMode, project, dataVersion, setSelectedFile, setFileContent,
    setPendingEditorHighlight, setActiveView, bumpDataVersion,
    colorMode, setColorMode, displayMode, graphMode, labelDisplayMode,
    edgeColorHex, edgeStrengthPercent, edgeStyle, edgeLabelsAlwaysVisible,
    isDarkTheme, themeColorsRef, showFilters, setShowFilters, setGraphStats, setRefreshGraph,
  }
}

export interface ComputeGraphDisplayDataParams {
  nodes: GraphNode[]
  edges: GraphEdge[]
  effectiveFilters: GraphFilterState
  maxChapter: number | null
  focusOverride: boolean | null
  focusNodeId: string | null
  displayMode: GraphDisplayMode
  focusDepth: 1 | 2 | 3 | 4 | 5
  inspectorNodeId: string | null
  foreshadowingStore: ForeshadowingStore | null
  /** 动态 Louvain 重算后的社区覆盖映射（不改写源数组） */
  communityOverrides?: ReadonlyMap<string, number> | null
  /** 通过 E 键/扩展按钮额外展开的节点集合（聚焦模式下并入可见子图） */
  extraExpandedNodeIds?: ReadonlySet<string>
}

/** 集中派生过滤图、章节时间轴、焦点邻域、可渲染边数、孤立节点与导图模型 */
export function useGraphDisplayData(params: ComputeGraphDisplayDataParams) {
  const {
    nodes: rawNodes, edges, effectiveFilters, maxChapter, focusOverride, focusNodeId,
    displayMode, focusDepth, inspectorNodeId, foreshadowingStore,
    communityOverrides, extraExpandedNodeIds,
  } = params

  const nodes = useMemo(() => {
    if (!communityOverrides || communityOverrides.size === 0) return rawNodes
    return rawNodes.map((n) => {
      const nextComm = communityOverrides.get(n.id)
      return nextComm !== undefined && nextComm !== n.community ? { ...n, community: nextComm } : n
    })
  }, [rawNodes, communityOverrides])

  const typeCounts = useMemo(
    () => nodes.reduce<Record<string, number>>((acc, n) => {
      acc[n.type] = (acc[n.type] ?? 0) + 1
      return acc
    }, {}),
    [nodes],
  )
  const filteredGraph = useMemo(() => applyGraphFilters(nodes, edges, effectiveFilters), [nodes, edges, effectiveFilters])
  const chapterRange = useMemo(() => {
    const nums = filteredGraph.nodes.filter((n) => n.type === "chapter").map(parseChapterNumber).filter((n): n is number => n !== null)
    if (nums.length === 0) return null
    return { min: Math.min(...nums), max: Math.max(...nums), current: maxChapter ?? Math.max(...nums) }
  }, [filteredGraph.nodes, maxChapter])
  const timelineGraph = useMemo(() => {
    if (!chapterRange || maxChapter === null || maxChapter >= chapterRange.max) return filteredGraph
    const visibleIds = new Set(
      filteredGraph.nodes
        .filter((n) => {
          if (n.type !== "chapter") return true
          const num = parseChapterNumber(n)
          return num === null || num <= maxChapter
        })
        .map((n) => n.id),
    )
    return {
      ...filteredGraph,
      nodes: filteredGraph.nodes.filter((n) => visibleIds.has(n.id)),
      edges: filteredGraph.edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target)),
    }
  }, [filteredGraph, chapterRange, maxChapter])

  const chapterCount = useMemo(() => filteredGraph.nodes.filter((n) => n.type === "chapter").length, [filteredGraph.nodes])
  const focusActive = focusOverride ?? (nodes.length > FOCUS_AUTO_THRESHOLD || chapterCount >= 10)
  const autoFocusNode = useMemo(() => pickDefaultFocus(timelineGraph.nodes), [timelineGraph.nodes])
  const effectiveFocusId =
    focusNodeId && timelineGraph.nodes.some((n) => n.id === focusNodeId)
      ? focusNodeId
      : autoFocusNode?.id ?? null
  const neighborhood = useMemo(() => {
    if (!focusActive || !effectiveFocusId || displayMode !== "graph") return null
    return extractNeighborhood(timelineGraph.nodes, timelineGraph.edges, {
      focusId: effectiveFocusId,
      depth: focusDepth,
      maxDepth: 5,
    })
  }, [focusActive, effectiveFocusId, displayMode, timelineGraph.nodes, timelineGraph.edges, focusDepth])

  const { displayNodes, displayEdges } = useMemo(() => {
    if (!neighborhood) {
      return { displayNodes: timelineGraph.nodes, displayEdges: timelineGraph.edges }
    }
    if (!extraExpandedNodeIds || extraExpandedNodeIds.size === 0) {
      return { displayNodes: neighborhood.nodes, displayEdges: neighborhood.edges }
    }
    const mergedIds = new Set(neighborhood.nodes.map((n) => n.id))
    for (const id of extraExpandedNodeIds) mergedIds.add(id)
    const mergedNodes = timelineGraph.nodes.filter((n) => mergedIds.has(n.id))
    const mergedIdSet = new Set(mergedNodes.map((n) => n.id))
    const mergedEdges = timelineGraph.edges.filter(
      (e) => mergedIdSet.has(e.source) && mergedIdSet.has(e.target),
    )
    return { displayNodes: mergedNodes, displayEdges: mergedEdges }
  }, [neighborhood, timelineGraph.nodes, timelineGraph.edges, extraExpandedNodeIds])
  const focusNode = effectiveFocusId ? timelineGraph.nodes.find((n) => n.id === effectiveFocusId) ?? null : null
  const displayNodeIdSet = useMemo(() => new Set(displayNodes.map((n) => n.id)), [displayNodes])
  const inspectorNode = useMemo(
    () => (inspectorNodeId ? nodes.find((n) => n.id === inspectorNodeId) ?? null : null),
    [inspectorNodeId, nodes],
  )
  const foreshadowingStatusMap = useMemo(() => {
    const map = new Map<string, string>()
    if (!foreshadowingStore) return map
    for (const item of foreshadowingStore.items) {
      if (item.name) map.set(item.name, item.status)
    }
    return map
  }, [foreshadowingStore])
  const graphMindMap = useMemo(
    () => buildGraphMindMap(filteredGraph.nodes, filteredGraph.edges),
    [filteredGraph.nodes, filteredGraph.edges],
  )
  const hiddenCount = nodes.length - filteredGraph.nodes.length
  const orphanNodeIds = useMemo(() => displayNodes.filter((n) => (n.linkCount ?? 0) <= 1).map((n) => n.id), [displayNodes])
  const renderableEdgeCount = useMemo(
    () => dedupeImportEdges(new Set(displayNodes.map((n) => n.id)), displayEdges).length,
    [displayNodes, displayEdges],
  )

  return {
    typeCounts, filteredGraph, chapterRange, timelineGraph, focusActive,
    neighborhood, displayNodes, displayEdges, focusNode, displayNodeIdSet,
    inspectorNode, foreshadowingStatusMap, graphMindMap, hiddenCount,
    orphanNodeIds, renderableEdgeCount,
  }
}

export interface BuildSigmaSettingsParams {
  edgeCount: number
  nodeCount: number
  edgeColorHex: string
  edgeStyle: GraphEdgeStyle
  edgeLabelsAlwaysVisible: boolean
  labelDisplayMode: GraphLabelDisplayMode
  themeColorsRef: { current: SigmaThemeColors }
}

/** 构建身份稳定的 Sigma settings 与视觉参数（避免主题切换重建实例） */
export function useStableSigmaSettings(params: BuildSigmaSettingsParams) {
  const {
    edgeCount, nodeCount, edgeColorHex, edgeStyle,
    edgeLabelsAlwaysVisible, labelDisplayMode, themeColorsRef,
  } = params
  const visualTier = nodeCount >= 500 ? 2 : nodeCount >= 100 ? 1 : 0
  const visualSettings = useMemo(
    () => getGraphVisualSettings(visualTier === 2 ? 500 : visualTier === 1 ? 100 : 0),
    [visualTier],
  )
  const renderEdgeLabels = edgeLabelsAlwaysVisible && shouldRenderEdgeLabels(edgeCount, false)
  const sigmaSettings = useMemo<Partial<Settings>>(
    () => ({
      allowInvalidContainer: true,
      renderEdgeLabels,
      defaultEdgeColor: edgeColorHex,
      defaultEdgeType: edgeTypeForStyle(edgeStyle),
      edgeProgramClasses: {
        line: EdgeLineProgram,
        clamped: EdgeClampedProgram,
        curve: EdgeCurveProgram,
        arrow: EdgeArrowProgram,
      },
      defaultNodeColor: "#94a3b8",
      labelSize: 13,
      labelWeight: "bold",
      labelColor: { color: themeColorsRef.current.label },
      edgeLabelSize: 14,
      edgeLabelWeight: "600",
      edgeLabelColor: { color: themeColorsRef.current.edgeLabel },
      labelDensity: labelDisplayMode === "all" ? 1 : labelDisplayMode === "focused" ? 0.25 : 0.4,
      labelGridCellSize: labelDisplayMode === "all" ? 40 : labelDisplayMode === "focused" ? 110 : 90,
      labelRenderedSizeThreshold: labelDisplayMode === "all" ? 0 : labelDisplayMode === "focused" ? 8 : 6,
      stagePadding: 30,
      nodeReducer: (_node, attrs) => {
        const result = { ...attrs }
        if (attrs.insightHighlight) {
          result.size = (attrs.size ?? visualSettings.baseNodeSize) * 1.5
          result.zIndex = 10
          result.forceLabel = true
        }
        if (attrs.hovering) {
          result.size = (attrs.size ?? visualSettings.baseNodeSize) * 1.4
          result.zIndex = 10
          result.forceLabel = true
        }
        if (attrs.dragging) {
          result.size = (attrs.size ?? visualSettings.baseNodeSize) * 1.35
          result.zIndex = 12
          result.forceLabel = true
        }
        if (attrs.dimmed) {
          result.color = mixColor(attrs.color ?? "#94a3b8", themeColorsRef.current.dimMix, 0.75)
          result.label = ""
          result.size = (attrs.size ?? visualSettings.baseNodeSize) * 0.6
        }
        return result
      },
      edgeReducer: (edge, attrs) => {
        const result = { ...attrs }
        if (attrs.dimmed) {
          result.color = mixColor(edgeColorHex, themeColorsRef.current.dimMix, 0.75)
          result.size = Math.max(0.06, (attrs.size ?? 0.3) * 0.5)
        }
        if (attrs.highlighted) {
          result.color = themeColorsRef.current.edgeHighlight
          result.size = Math.max(2, (attrs.size ?? 1) * 1.5)
          const relation = attrs.relation as string | undefined
          if (relation) {
            result.label = NOVEL_RELATION_LABELS[relation as keyof typeof NOVEL_RELATION_LABELS] ?? relation
          } else {
            const parts = edge.split("->")
            if (parts.length === 2) result.label = `${parts[0]} \u2194 ${parts[1]}`
          }
          result.forceLabel = true
        }
        return result
      },
    }),
    [renderEdgeLabels, edgeColorHex, edgeStyle, labelDisplayMode, themeColorsRef, visualSettings],
  )

  return { visualSettings, sigmaSettings }
}

export { GRAPH_MODE_PRESETS }
