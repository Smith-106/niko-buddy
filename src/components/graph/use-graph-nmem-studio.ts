// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格图谱交互与算法工作台状态 Hook：
 * 集中管理动态分辨率 Louvain 聚类、PageRank 核心度、最短路径探查、套索/Ctrl 多选、
 * 邻域展开（E）、探索面包屑回退、社区气泡开关（C）、画布悬浮微卡与全局快捷键。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import {
  clampLouvainResolution,
  computeNodeHops,
  computePageRank,
  findShortestPath,
  runLouvainClustering,
  type PageRankResult,
  type ShortestPathResult,
} from "@/lib/graph-algorithms"
import { toast } from "@/lib/toast"
import { isImeComposing } from "@/lib/keyboard-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { GraphInteractionMode } from "./graph-top-toolbar"
import type { GraphRightTab } from "./graph-right-workbench"
import { createGraphHoverChannel } from "./graph-hover-card"

export interface UseGraphNmemStudioParams {
  readonly projectPath: string
  readonly nodes: GraphNode[]
  readonly edges: GraphEdge[]
  readonly displayNodes: GraphNode[]
  readonly displayEdges: GraphEdge[]
  readonly baseCommunities: CommunityInfo[]
  readonly focusNodeId: string | null
  readonly inspectorNodeId: string | null
  readonly displayMode: string
  readonly colorMode: "type" | "community"
  readonly setColorMode?: (mode: "type" | "community") => void
  readonly customClusterAssignments: Map<string, number> | null
  readonly setCustomClusterAssignments: (next: Map<string, number> | null) => void
  readonly setExtraExpandedIds: (updater: (prev: Set<string>) => Set<string>) => void
  readonly setFocusNodeId: (id: string | null) => void
  readonly setFocusOverride: (v: boolean | null) => void
  readonly setInspectorNodeId: (id: string | null) => void
  readonly setHighlightedNodes: (ids: Set<string>) => void
  readonly setOrphanHighlight: (v: boolean) => void
  readonly focusCamera: (nodeId: string) => void
  readonly t: TFunction
}

function computeGraphTopologyKey(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
): string {
  let hash = 2166136261
  const mix = (text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }
  }
  for (const node of nodes) {
    mix(node.id)
    mix("|")
  }
  mix("#")
  for (const edge of edges) {
    mix(edge.source)
    mix("->")
    mix(edge.target)
    mix(edge.relation ?? "")
    mix(",")
  }
  return `${nodes.length}:${edges.length}:${hash >>> 0}`
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable
}

function toggleElementFullscreen(
  el: HTMLElement | null,
  setIsFullscreen: Dispatch<SetStateAction<boolean>>,
): void {
  if (!el || typeof document === "undefined") {
    setIsFullscreen((v) => !v)
    return
  }
  if (document.fullscreenElement) {
    void document.exitFullscreen?.().catch((err) => {
      logger.warn("useGraphNmemStudio", "exitFullscreen failed", { error: toErrorMessage(err) })
    })
    setIsFullscreen(false)
  } else if (typeof el.requestFullscreen === "function") {
    void el.requestFullscreen()
      .then(() => setIsFullscreen(true))
      .catch((err) => {
        logger.warn("useGraphNmemStudio", "requestFullscreen failed", { error: toErrorMessage(err) })
        setIsFullscreen((v) => !v)
      })
  } else {
    setIsFullscreen((v) => !v)
  }
}

interface UseGraphAlgoStateParams {
  readonly nodes: GraphNode[]
  readonly edges: GraphEdge[]
  readonly displayNodes: GraphNode[]
  readonly baseCommunities: CommunityInfo[]
  readonly setColorMode?: (mode: "type" | "community") => void
  readonly customClusterAssignments: Map<string, number> | null
  readonly setCustomClusterAssignments: (next: Map<string, number> | null) => void
  readonly setExtraExpandedIds: (updater: (prev: Set<string>) => Set<string>) => void
  readonly setShowBubbles: Dispatch<SetStateAction<boolean>>
  readonly setHighlightedNodes: (ids: Set<string>) => void
  readonly setOrphanHighlight: (v: boolean) => void
  readonly focusCamera: (nodeId: string) => void
  readonly t: TFunction
}

function useGraphAlgoState(params: UseGraphAlgoStateParams) {
  const {
    nodes, edges, displayNodes, baseCommunities, setColorMode,
    customClusterAssignments, setCustomClusterAssignments, setExtraExpandedIds,
    setShowBubbles, setHighlightedNodes, setOrphanHighlight, focusCamera, t,
  } = params

  const [louvainResolution, setLouvainResolution] = useState(1.0)
  const [customCommunities, setCustomCommunities] = useState<CommunityInfo[] | null>(null)
  const [activeCommunityId, setActiveCommunityId] = useState<number | null>(null)
  const [pageRankResult, setPageRankResult] = useState<PageRankResult | null>(null)
  const [scaleByPageRank, setScaleByPageRank] = useState(false)
  const [pathStartId, setPathStartId] = useState("")
  const [pathEndId, setPathEndId] = useState("")
  const [shortestPath, setShortestPath] = useState<ShortestPathResult | null>(null)

  const invalidateDerivedAlgo = useCallback(() => {
    setCustomClusterAssignments(null)
    setCustomCommunities(null)
    setActiveCommunityId(null)
    setPageRankResult(null)
    setShortestPath(null)
  }, [setCustomClusterAssignments])

  const resetAlgoState = useCallback(() => {
    invalidateDerivedAlgo()
    setScaleByPageRank(false)
    setPathStartId("")
    setPathEndId("")
  }, [invalidateDerivedAlgo])

  const effectiveCommunities = customCommunities ?? baseCommunities

  const pageRankScoreMap = useMemo(() => {
    if (!pageRankResult) return undefined
    const map = new Map<string, number>()
    for (const [id, entry] of pageRankResult.entries) map.set(id, entry.normalizedScore)
    return map
  }, [pageRankResult])

  const pathEdgeKeySet = useMemo(() => {
    if (!shortestPath?.found || shortestPath.edgeKeys.length === 0) return undefined
    return new Set(shortestPath.edgeKeys)
  }, [shortestPath])

  const handleComputeClustering = useCallback(() => {
    const res = runLouvainClustering(nodes, edges, clampLouvainResolution(louvainResolution))
    setCustomClusterAssignments(res.assignments)
    setCustomCommunities(res.communities)
    setShowBubbles(true)
    setColorMode?.("community")
    setActiveCommunityId(null)
    toast.success(
      t("graph.nmem.clusteringComputed", {
        count: res.communities.length,
        resolution: res.resolution.toFixed(1),
      }),
    )
  }, [nodes, edges, louvainResolution, setColorMode, setCustomClusterAssignments, setShowBubbles, t])

  const handleClearClustering = useCallback(() => {
    setCustomClusterAssignments(null)
    setCustomCommunities(null)
    setShowBubbles(false)
    setActiveCommunityId(null)
    setHighlightedNodes(new Set())
  }, [setCustomClusterAssignments, setHighlightedNodes, setShowBubbles])

  const handleSelectCommunityCluster = useCallback(
    (communityId: number) => {
      if (activeCommunityId === communityId) {
        setActiveCommunityId(null)
        setHighlightedNodes(new Set())
        return
      }
      const memberIds = displayNodes
        .filter((n) => (customClusterAssignments?.get(n.id) ?? n.community) === communityId)
        .map((n) => n.id)
      setOrphanHighlight(false)
      setActiveCommunityId(communityId)
      setHighlightedNodes(new Set(memberIds))
      if (memberIds[0]) focusCamera(memberIds[0])
    },
    [activeCommunityId, customClusterAssignments, displayNodes, focusCamera, setHighlightedNodes, setOrphanHighlight],
  )

  const handleComputePageRank = useCallback(() => {
    const result = computePageRank(nodes, edges)
    setPageRankResult(result)
    setScaleByPageRank(true)
    toast.success(t("graph.nmem.pageRankComputed", { count: result.ranked.length }))
  }, [nodes, edges, t])

  const handleClearPageRank = useCallback(() => {
    setPageRankResult(null)
    setScaleByPageRank(false)
  }, [])

  const runPathSearch = useCallback(
    (startId: string, endId: string) => {
      const result = findShortestPath(nodes, edges, startId, endId)
      setShortestPath(result)
      setPathStartId(startId)
      setPathEndId(endId)
      if (result.found && result.nodeIds.length > 0) {
        setOrphanHighlight(false)
        setActiveCommunityId(null)
        // 聚焦模式下自动并入路径经过的所有节点，保证最短路径在画布上完整可见
        setExtraExpandedIds((prev) => new Set([...prev, ...result.nodeIds]))
        setHighlightedNodes(new Set(result.nodeIds))
        focusCamera(result.nodeIds[0])
      } else {
        setHighlightedNodes(new Set())
      }
    },
    [edges, focusCamera, nodes, setExtraExpandedIds, setHighlightedNodes, setOrphanHighlight],
  )

  const handleClearShortestPath = useCallback(() => {
    setShortestPath(null)
    setHighlightedNodes(new Set())
  }, [setHighlightedNodes])

  return {
    louvainResolution, setLouvainResolution,
    effectiveCommunities, activeCommunityId, setActiveCommunityId,
    pageRankResult, pageRankScoreMap, scaleByPageRank, setScaleByPageRank,
    pathStartId, setPathStartId, pathEndId, setPathEndId,
    shortestPath, setShortestPath, pathEdgeKeySet,
    invalidateDerivedAlgo, resetAlgoState,
    handleComputeClustering, handleClearClustering, handleSelectCommunityCluster,
    handleComputePageRank, handleClearPageRank,
    runPathSearch, handleClearShortestPath,
  }
}

function useGraphKeyboardShortcuts(params: {
  displayMode: string
  focusNodeId: string | null
  inspectorNodeId: string | null
  connectModalOpen: boolean
  interactionMode: GraphInteractionMode
  hasActiveOverlaySelection: boolean
  onExpandNeighbors: (nodeId: string) => void
  setShiftHeld: Dispatch<SetStateAction<boolean>>
  setShowBubbles: Dispatch<SetStateAction<boolean>>
  setInteractionMode: Dispatch<SetStateAction<GraphInteractionMode>>
  setSelectedMultiIds: Dispatch<SetStateAction<string[]>>
  setShortestPath: Dispatch<SetStateAction<ShortestPathResult | null>>
  setActiveCommunityId: Dispatch<SetStateAction<number | null>>
  setConnectModalOpen: Dispatch<SetStateAction<boolean>>
  setHighlightedNodes: (ids: Set<string>) => void
  setInspectorNodeId: (id: string | null) => void
}) {
  const {
    displayMode, focusNodeId, inspectorNodeId, connectModalOpen, interactionMode,
    hasActiveOverlaySelection, onExpandNeighbors,
    setShiftHeld, setShowBubbles, setInteractionMode, setSelectedMultiIds,
    setShortestPath, setActiveCommunityId, setConnectModalOpen,
    setHighlightedNodes, setInspectorNodeId,
  } = params

  useEffect(() => {
    if (displayMode !== "graph") return
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (event.key === "Shift") setShiftHeld(true)
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const key = event.key.toLowerCase()
      if (key === "escape") {
        // 严格分层 Escape 链：连线表单 -> 输入框透传 -> 套索模式 -> 路径/多选/社区高亮 -> 详情抽屉
        if (connectModalOpen) {
          event.preventDefault()
          setConnectModalOpen(false)
          return
        }
        if (isEditableKeyboardTarget(event.target)) return
        if (interactionMode === "lasso") {
          setInteractionMode("pointer")
          return
        }
        if (hasActiveOverlaySelection) {
          setSelectedMultiIds([])
          setShortestPath(null)
          setActiveCommunityId(null)
          setHighlightedNodes(new Set())
          return
        }
        if (inspectorNodeId) {
          setInspectorNodeId(null)
        }
        return
      }
      if (isEditableKeyboardTarget(event.target)) return
      if (key === "c") {
        setShowBubbles((prev) => !prev)
      } else if (key === "l") {
        setInteractionMode((prev) => (prev === "lasso" ? "pointer" : "lasso"))
      } else if (key === "e") {
        const target = inspectorNodeId ?? focusNodeId
        if (target) onExpandNeighbors(target)
      }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Shift") setShiftHeld(false)
    }
    const onWindowBlur = () => setShiftHeld(false)
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("keyup", onKeyUp)
    window.addEventListener("blur", onWindowBlur)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("keyup", onKeyUp)
      window.removeEventListener("blur", onWindowBlur)
    }
  }, [
    displayMode, focusNodeId, inspectorNodeId, connectModalOpen, interactionMode,
    hasActiveOverlaySelection, onExpandNeighbors,
    setShiftHeld, setShowBubbles, setInteractionMode, setSelectedMultiIds,
    setShortestPath, setActiveCommunityId, setConnectModalOpen,
    setHighlightedNodes, setInspectorNodeId,
  ])
}

function useGraphSelectionAndTrailHandlers(params: {
  edges: GraphEdge[]
  inspectorNodeId: string | null
  trailHistory: string[]
  selectedMultiIds: string[]
  focusCamera: (nodeId: string) => void
  setExtraExpandedIds: (updater: (prev: Set<string>) => Set<string>) => void
  setFocusNodeId: (id: string | null) => void
  setFocusOverride: (v: boolean | null) => void
  setInspectorNodeId: (id: string | null) => void
  setHighlightedNodes: (ids: Set<string>) => void
  setOrphanHighlight: (v: boolean) => void
  setActiveCommunityId: Dispatch<SetStateAction<number | null>>
  setInteractionMode: Dispatch<SetStateAction<GraphInteractionMode>>
  setRightPanelOpen: Dispatch<SetStateAction<boolean>>
  setRightTab: Dispatch<SetStateAction<GraphRightTab>>
  setSelectedMultiIds: Dispatch<SetStateAction<string[]>>
  setTrailHistory: Dispatch<SetStateAction<string[]>>
  setConnectModalOpen: Dispatch<SetStateAction<boolean>>
  setPathStartId: Dispatch<SetStateAction<string>>
  runPathSearch: (startId: string, endId: string) => void
  t: TFunction
}) {
  const {
    edges, inspectorNodeId, trailHistory, selectedMultiIds, focusCamera,
    setExtraExpandedIds, setFocusNodeId, setFocusOverride,
    setInspectorNodeId, setHighlightedNodes, setOrphanHighlight, setActiveCommunityId,
    setInteractionMode, setRightPanelOpen, setRightTab, setSelectedMultiIds,
    setTrailHistory, setConnectModalOpen, setPathStartId, runPathSearch, t,
  } = params

  const trailHistoryRef = useRef(trailHistory)
  trailHistoryRef.current = trailHistory
  const selectedMultiIdsRef = useRef(selectedMultiIds)
  selectedMultiIdsRef.current = selectedMultiIds

  const handleExpandNeighbors = useCallback(
    (nodeId: string) => {
      const neighborIds = new Set<string>([nodeId])
      for (const edge of edges) {
        if (edge.source === nodeId) neighborIds.add(edge.target)
        else if (edge.target === nodeId) neighborIds.add(edge.source)
      }
      setExtraExpandedIds((prev) => new Set([...prev, ...neighborIds]))
      setFocusNodeId(nodeId)
      focusCamera(nodeId)
      toast.info(t("graph.nmem.expandedNeighborsToast", { count: Math.max(0, neighborIds.size - 1) }))
    },
    [edges, focusCamera, setExtraExpandedIds, setFocusNodeId, t],
  )

  const pushTrailNode = useCallback((prevNodeId: string | null, nextNodeId: string) => {
    if (!prevNodeId || prevNodeId === nextNodeId) return
    setTrailHistory((prev) => [...prev.slice(-19), prevNodeId])
  }, [setTrailHistory])

  const handleStepBack = useCallback((onNavigateToNode: (nodeId: string) => void) => {
    const prev = trailHistoryRef.current
    if (prev.length === 0) return
    const targetId = prev[prev.length - 1]
    const nextHistory = prev.slice(0, -1)
    trailHistoryRef.current = nextHistory
    setTrailHistory(nextHistory)
    setConnectModalOpen(false)
    setSelectedMultiIds([])
    onNavigateToNode(targetId)
  }, [setConnectModalOpen, setSelectedMultiIds, setTrailHistory])

  const handleCtrlToggleMultiSelect = useCallback(
    (nodeId: string) => {
      const prev = selectedMultiIdsRef.current
      const next =
        prev.length === 0 && inspectorNodeId && inspectorNodeId !== nodeId
          ? [inspectorNodeId, nodeId]
          : prev.includes(nodeId)
            ? prev.filter((id) => id !== nodeId)
            : [...prev, nodeId]
      selectedMultiIdsRef.current = next
      setSelectedMultiIds(next)
      setOrphanHighlight(false)
      setActiveCommunityId(null)
      setHighlightedNodes(new Set(next))
      if (next.length >= 2) {
        setConnectModalOpen(false)
        setInspectorNodeId(null)
        setRightPanelOpen(true)
        setRightTab("inspection")
      }
    },
    [inspectorNodeId, setActiveCommunityId, setConnectModalOpen, setHighlightedNodes, setInspectorNodeId, setOrphanHighlight, setRightPanelOpen, setRightTab, setSelectedMultiIds],
  )

  const handleLassoSelect = useCallback(
    (nodeIds: string[]) => {
      const unique = Array.from(new Set(nodeIds))
      setSelectedMultiIds(unique)
      setInteractionMode("pointer")
      setOrphanHighlight(false)
      setActiveCommunityId(null)
      setHighlightedNodes(new Set(unique))
      setRightPanelOpen(true)
      setRightTab("inspection")
      setInspectorNodeId(unique.length === 1 ? unique[0] : null)
    },
    [setActiveCommunityId, setHighlightedNodes, setInspectorNodeId, setInteractionMode, setOrphanHighlight, setRightPanelOpen, setRightTab, setSelectedMultiIds],
  )

  const handleClearMultiSelect = useCallback(() => {
    setSelectedMultiIds([])
    setHighlightedNodes(new Set())
  }, [setHighlightedNodes, setSelectedMultiIds])

  const handleFindPathFromNode = useCallback((nodeId: string) => {
    setPathStartId(nodeId)
    setRightPanelOpen(true)
    setRightTab("algo")
  }, [setPathStartId, setRightPanelOpen, setRightTab])

  const handleFindPathBetweenSelected = useCallback(
    (startId: string, endId: string) => {
      setRightPanelOpen(true)
      setRightTab("algo")
      setFocusOverride(false)
      runPathSearch(startId, endId)
    },
    [runPathSearch, setFocusOverride, setRightPanelOpen, setRightTab],
  )

  return {
    handleExpandNeighbors, pushTrailNode, handleStepBack,
    handleCtrlToggleMultiSelect, handleLassoSelect, handleClearMultiSelect,
    handleFindPathFromNode, handleFindPathBetweenSelected,
  }
}

export function useGraphNmemStudio(params: UseGraphNmemStudioParams) {
  const {
    projectPath, nodes, edges, displayNodes, displayEdges, baseCommunities, focusNodeId, inspectorNodeId,
    displayMode, colorMode, setColorMode, customClusterAssignments, setCustomClusterAssignments,
    setExtraExpandedIds, setFocusNodeId, setFocusOverride, setInspectorNodeId,
    setHighlightedNodes, setOrphanHighlight, focusCamera, t,
  } = params

  const [rightPanelOpen, setRightPanelOpen] = useState(true)
  const [rightTab, setRightTab] = useState<GraphRightTab>("inspection")
  const [showBubbles, setShowBubbles] = useState(false)
  const [interactionMode, setInteractionMode] = useState<GraphInteractionMode>("pointer")
  const [shiftHeld, setShiftHeld] = useState(false)
  const hoverChannel = useMemo(() => createGraphHoverChannel(), [])
  const emitNodeHover = useCallback((nodeId: string | null) => {
    hoverChannel.emit(nodeId)
  }, [hoverChannel])
  const [selectedMultiIds, setSelectedMultiIds] = useState<string[]>([])
  const [trailHistory, setTrailHistory] = useState<string[]>([])
  const [recenterSignal, setRecenterSignal] = useState(0)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [connectModalOpen, setConnectModalOpen] = useState(false)

  const algo = useGraphAlgoState({
    nodes, edges, displayNodes, baseCommunities, setColorMode,
    customClusterAssignments, setCustomClusterAssignments, setExtraExpandedIds,
    setShowBubbles, setHighlightedNodes, setOrphanHighlight, focusCamera, t,
  })
  const { invalidateDerivedAlgo, resetAlgoState, setActiveCommunityId, setPathStartId, setShortestPath, runPathSearch } = algo

  const prevProjectPathRef = useRef(projectPath)
  useEffect(() => {
    if (prevProjectPathRef.current === projectPath) return
    prevProjectPathRef.current = projectPath
    resetAlgoState()
    setExtraExpandedIds(() => new Set())
    setSelectedMultiIds([])
    setTrailHistory([])
    setConnectModalOpen(false)
    setHighlightedNodes(new Set())
  }, [projectPath, resetAlgoState, setExtraExpandedIds, setHighlightedNodes])

  const topologyKey = useMemo(() => computeGraphTopologyKey(nodes, edges), [nodes, edges])
  const prevTopologyKeyRef = useRef(topologyKey)
  useEffect(() => {
    if (prevTopologyKeyRef.current === topologyKey) return
    prevTopologyKeyRef.current = topologyKey
    invalidateDerivedAlgo()
    const validIds = new Set(nodes.map((n) => n.id))
    setSelectedMultiIds((prev) => prev.filter((id) => validIds.has(id)))
    setExtraExpandedIds((prev) => {
      const next = new Set<string>()
      for (const id of prev) {
        if (validIds.has(id)) next.add(id)
      }
      return next
    })
  }, [topologyKey, nodes, invalidateDerivedAlgo, setExtraExpandedIds])

  useEffect(() => {
    if (typeof document === "undefined") return
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement))
    }
    document.addEventListener("fullscreenchange", onFullscreenChange)
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange)
  }, [])

  const hopsMap = useMemo(
    () => computeNodeHops(displayEdges, focusNodeId, 5),
    [displayEdges, focusNodeId],
  )

  const selection = useGraphSelectionAndTrailHandlers({
    edges, inspectorNodeId, trailHistory, selectedMultiIds, focusCamera,
    setExtraExpandedIds, setFocusNodeId, setFocusOverride,
    setInspectorNodeId, setHighlightedNodes, setOrphanHighlight, setActiveCommunityId,
    setInteractionMode, setRightPanelOpen, setRightTab, setSelectedMultiIds,
    setTrailHistory, setConnectModalOpen, setPathStartId, runPathSearch, t,
  })

  useGraphKeyboardShortcuts({
    displayMode, focusNodeId, inspectorNodeId, connectModalOpen, interactionMode,
    hasActiveOverlaySelection: Boolean(
      algo.shortestPath || selectedMultiIds.length > 0 || algo.activeCommunityId !== null,
    ),
    onExpandNeighbors: selection.handleExpandNeighbors,
    setShiftHeld, setShowBubbles, setInteractionMode, setSelectedMultiIds,
    setShortestPath, setActiveCommunityId, setConnectModalOpen,
    setHighlightedNodes, setInspectorNodeId,
  })

  const handleToggleFullscreen = useCallback(
    (el: HTMLElement | null) => toggleElementFullscreen(el, setIsFullscreen),
    [],
  )

  return {
    rightPanelOpen, setRightPanelOpen,
    rightTab, setRightTab,
    showBubbles, setShowBubbles,
    interactionMode, setInteractionMode,
    lassoActive: interactionMode === "lasso" || shiftHeld,
    hoverChannel, emitNodeHover,
    selectedMultiIds, setSelectedMultiIds,
    trailHistory,
    recenterSignal, triggerRecenter: () => setRecenterSignal((n) => n + 1),
    isFullscreen, handleToggleFullscreen,
    connectModalOpen, setConnectModalOpen,
    customClusterAssignments,
    hasCustomClustering: customClusterAssignments !== null,
    colorByCommunity: colorMode === "community",
    toggleColorByCommunity: () => setColorMode?.(colorMode === "community" ? "type" : "community"),
    hopsMap,
    ...algo,
    ...selection,
  }
}
