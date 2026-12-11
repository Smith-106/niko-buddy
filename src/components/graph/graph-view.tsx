import { useEffect, useCallback, useMemo, useState, useRef, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import "@react-sigma/core/lib/style.css"
import { Network, EyeOff, FileText, Crosshair, ArrowRight } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { readFile, writeFileAtomic, createDirectory, fileExists } from "@/commands/fs"
import type { GraphEdge, GraphNode } from "@/lib/wiki-graph"
import { buildEditableGraphNodePage } from "@/lib/graph-node-page"
import type { KnowledgeGap, SurprisingConnection } from "@/lib/graph-insights"
import { DEFAULT_GRAPH_FILTERS, type GraphFilterState } from "@/lib/graph-filters"
import { NOVEL_NODE_TYPE_LABELS, loadForeshadowingTracker, type ForeshadowingStore } from "@/lib/novel/memory"
import { DEFAULT_LAYOUT_PRESET, type GraphLayoutPresetKey } from "@/lib/graph-layout"
import { GRAPH_MODE_PRESETS, type GraphMode } from "@/lib/graph-mode"
import { formatOperationError } from "@/lib/format-operation-error"
import { NODE_TYPE_COLORS, hexToRgba } from "@/lib/graph-style"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import { GraphInsightsPanel } from "./graph-insights-panel"
import {
  GraphFilterCanvasTogglePill,
  GraphInteractiveFilterPanel,
} from "./graph-interactive-filter-panel"
import {
  GraphFrostedCanvasBar,
  GraphTopSearchBar,
  type GraphDepthValue,
} from "./graph-top-toolbar"
import { GraphRightWorkbench } from "./graph-right-workbench"
import { useGraphNmemStudio } from "./use-graph-nmem-studio"
import {
  BASE_NODE_TYPE_KEYS,
  NOVEL_NODE_TYPE_KEYS,
  parseChapterNumber,
  useGraphDisplayData,
  useGraphStoreBindings,
  useStableSigmaSettings,
} from "./graph-view-derived"
import {
  saveEditedGraphNodeCore,
  useCanvasPreferenceSync,
  useDashboardHiddenTypes,
  useGraphCanvasInterop,
  useGraphDataLoader,
  useGraphNodeNavigation,
} from "./use-graph-view-controller"
import {
  GraphCanvasInteropBar,
  GraphCanvasStage,
  GraphChapterTimelineBar,
  GraphEmptyStateView,
} from "./graph-view-stage"

export { parseChapterNumber }

type WikiState = ReturnType<typeof useWikiStore.getState>

function useForeshadowingTracker(project: WikiState["project"]): ForeshadowingStore | null {
  const [foreshadowingStore, setForeshadowingStore] = useState<ForeshadowingStore | null>(null)
  useEffect(() => {
    if (!project) return
    let cancelled = false
    const path = project.path
    loadForeshadowingTracker(path)
      .then((store) => {
        if (!cancelled) setForeshadowingStore(store)
      })
      .catch((err) => {
        if (cancelled) return
        console.error("[Graph] foreshadowing tracker load failed:", toErrorMessage(err))
        setForeshadowingStore(null)
      })
    return () => {
      cancelled = true
    }
  }, [project])
  return foreshadowingStore
}

function useNodeTypeLabels(novelMode: boolean, t: TFunction): Record<string, string> {
  const [nodeTypeLabels, setNodeTypeLabels] = useState<Record<string, string>>({})
  useEffect(() => {
    const labels: Record<string, string> = {
      concept: t(novelMode ? "novel.graph.nodeTypeLabels.concept" : "graph.nodeTypeLabels.concept"),
    }
    for (const k of BASE_NODE_TYPE_KEYS) labels[k] = t(`graph.nodeTypeLabels.${k}`)
    if (novelMode) {
      for (const k of NOVEL_NODE_TYPE_KEYS) labels[k] = t(`novel.graph.nodeTypeLabels.${k}`)
    }
    setNodeTypeLabels(labels)
  }, [t, novelMode])
  return nodeTypeLabels
}

function computeEffectiveGraphFilters(
  filters: GraphFilterState,
  graphMode: GraphMode,
  dashboardHiddenTypes: ReadonlySet<string>,
): GraphFilterState {
  const modePreset = GRAPH_MODE_PRESETS[graphMode]
  const combinedHiddenTypes = new Set(filters.hiddenTypes)
  for (const hiddenType of dashboardHiddenTypes) {
    combinedHiddenTypes.add(hiddenType)
  }
  /* v8 ignore next */
  if (modePreset.hiddenNodeTypes) {
    for (const hiddenType of modePreset.hiddenNodeTypes) {
      combinedHiddenTypes.add(hiddenType)
    }
  }
  return {
    ...filters,
    hideStructural: modePreset.hideStructural,
    hideIsolated: modePreset.hideIsolated,
    hiddenTypes: combinedHiddenTypes,
    allowedNodeTypes: modePreset.allowedNodeTypes,
    minimumEdgeWeight: modePreset.minimumEdgeWeight,
  }
}

interface UseGraphSearchAndEditingParams {
  project: WikiState["project"]
  nodes: GraphNode[]
  t: TFunction
  focusCamera: (nodeId: string) => void
  openNodeFile: (node: GraphNode) => Promise<void>
  setFocusNodeId: Dispatch<SetStateAction<string | null>>
  setInspectorNodeId: Dispatch<SetStateAction<string | null>>
  setHighlightedNodes: (next: Set<string>) => void
  setOrphanHighlight: Dispatch<SetStateAction<boolean>>
  setNodeMenu: Dispatch<SetStateAction<{ nodeId: string; x: number; y: number } | null>>
  setError: Dispatch<SetStateAction<string | null>>
  setSelectedFile: WikiState["setSelectedFile"]
  setFileContent: WikiState["setFileContent"]
  setActiveView: WikiState["setActiveView"]
  bumpDataVersion: WikiState["bumpDataVersion"]
}

function useGraphSearchAndEditing(params: UseGraphSearchAndEditingParams) {
  const {
    project, nodes, t, focusCamera, openNodeFile, setFocusNodeId, setInspectorNodeId,
    setHighlightedNodes, setOrphanHighlight, setNodeMenu, setError,
    setSelectedFile, setFileContent, setActiveView, bumpDataVersion,
  } = params
  const [editingNode, setEditingNode] = useState<GraphNode | null>(null)
  const [editingPath, setEditingPath] = useState("")
  const [editingContent, setEditingContent] = useState("")
  const [editStatus, setEditStatus] = useState<string | null>(null)
  const [savingNode, setSavingNode] = useState(false)

  const handleSearchSelectNode = useCallback(
    (nodeId: string) => {
      const node = nodes.find((n) => n.id === nodeId)
      /* v8 ignore next -- 台账 graph-view.tsx L398：搜索列表取 timelineGraph.nodes（filteredGraph.nodes 的子集，L604），而 filteredGraph = applyGraphFilters(nodes)（L581）恒为 nodes 子集；列表与处理器同属一个渲染帧，故 nodeId 必在 nodes 中 */
      if (!node) return
      setFocusNodeId(nodeId)
      focusCamera(nodeId)
      setInspectorNodeId(nodeId)
      setHighlightedNodes(new Set())
      setOrphanHighlight(false)
      void openNodeFile(node).catch((err) => {
        console.error("Failed to open wiki page:", err)
      })
    },
    [focusCamera, nodes, openNodeFile, setFocusNodeId, setHighlightedNodes, setInspectorNodeId, setOrphanHighlight],
  )

  const handleEditNode = useCallback(
    async (node: GraphNode) => {
      /* v8 ignore next */
      if (!project) return
      const page = buildEditableGraphNodePage(project.path, node)
      let content = page.content
      try {
        if (await fileExists(page.path)) content = await readFile(page.path)
      } catch (err) {
        setError(formatOperationError(t, err))
        setNodeMenu(null)
        return
      }
      setEditingNode(node)
      setEditingPath(page.path)
      setEditingContent(content)
      setEditStatus(null)
      setNodeMenu(null)
    },
    [project, setError, setNodeMenu, t],
  )

  const handleOpenNodeProfilePage = useCallback(
    async (node: GraphNode) => {
      /* v8 ignore next */
      if (!project) return
      const page = buildEditableGraphNodePage(project.path, node)
      let content = page.content
      let created = false
      try {
        if (await fileExists(page.path)) {
          content = await readFile(page.path)
        } else {
          const dir = page.path.split(/[/\\]/).slice(0, -1).join("/")
          if (dir) await createDirectory(dir)
          await writeFileAtomic(page.path, content)
          created = true
        }
        setSelectedFile(page.path)
        setFileContent(content)
        setActiveView("sources")
        setNodeMenu(null)
        if (created) bumpDataVersion()
      } catch (err) {
        console.error("Failed to open node profile page:", err)
        setError(formatOperationError(t, err))
      }
    },
    [project, setSelectedFile, setFileContent, setActiveView, setNodeMenu, setError, bumpDataVersion, t],
  )

  const handleSaveNodeEdit = useCallback(async () => {
    /* v8 ignore next */
    if (!project || !editingNode || !editingPath) return
    setSavingNode(true)
    setEditStatus(null)
    try {
      const nextStatus = await saveEditedGraphNodeCore({
        projectPath: project.path, editingNode, editingPath, editingContent,
        setSelectedFile, setFileContent, bumpDataVersion, t,
      })
      setEditStatus(nextStatus)
    } catch (err) {
      setEditStatus(`${t("graph.saveNodeFailed")}：${toErrorMessage(err)}`)
    } finally {
      setSavingNode(false)
    }
  }, [project, editingNode, editingPath, editingContent, setSelectedFile, setFileContent, bumpDataVersion, t])

  const handleCancelNodeEdit = useCallback(() => {
    setEditingNode(null)
    setEditingPath("")
    setEditingContent("")
    setEditStatus(null)
  }, [])

  return {
    editingNode, editingPath, editingContent, setEditingContent, editStatus, savingNode,
    handleSearchSelectNode, handleEditNode, handleOpenNodeProfilePage, handleSaveNodeEdit, handleCancelNodeEdit,
  }
}

interface GraphNodeContextMenuProps {
  contextNode: GraphNode
  x: number
  y: number
  novelMode: boolean
  nodes: GraphNode[]
  edges: GraphEdge[]
  onJumpToEditor: (nodeId: string) => void
  onOpenProfilePage: (node: GraphNode) => void
  onSetFocus: (nodeId: string) => void
  onBatchExtract: (chapter: number | null) => void
  onHideNode: (nodeId: string) => void
}

function GraphNodeContextMenu(props: GraphNodeContextMenuProps) {
  const { t } = useTranslation()
  const { contextNode, x, y, novelMode, nodes, edges } = props
  return (
    <div className="absolute z-20 w-56 rounded-md border bg-background py-1 text-xs elevation-3" style={{ left: x, top: y }} onClick={(e) => e.stopPropagation()}>
      <div className="border-b px-3 py-2 min-w-0">
        <div className="truncate font-medium text-foreground min-w-0">{contextNode.label}</div>
        <div className="text-muted-foreground">{t("graph.contextNodeLinks", { count: contextNode.linkCount })}</div>
        {novelMode && NOVEL_NODE_TYPE_LABELS[contextNode.type as keyof typeof NOVEL_NODE_TYPE_LABELS] && (() => {
          /* v8 ignore next -- novelMode 下 type 恒在 NOVEL_NODE_TYPE_LABELS → 恒有颜色 */
          const typeColor = NODE_TYPE_COLORS[contextNode.type] ?? "#94a3b8"
          return (
            <span className="mt-1 inline-block rounded px-1.5 py-0.5 text-xs font-medium" style={{ backgroundColor: hexToRgba(typeColor, 0.15), color: typeColor }}>
              {NOVEL_NODE_TYPE_LABELS[contextNode.type as keyof typeof NOVEL_NODE_TYPE_LABELS]}
            </span>
          )
        })()}
      </div>
      {novelMode && (() => {
        const nodeEdges = edges.filter((e) => e.source === contextNode.id || e.target === contextNode.id)
        if (nodeEdges.length === 0) return null
        return (
          <div className="border-b px-3 py-2 max-h-32 overflow-y-auto">
            <div className="text-muted-foreground mb-1">{t("novel.graph.relations")}</div>
            {nodeEdges.slice(0, 8).map((edge) => {
              const isSource = edge.source === contextNode.id
              const otherId = isSource ? edge.target : edge.source
              const otherNode = nodes.find((n) => n.id === otherId)
              return <div key={`${edge.source}-${edge.target}`} className="text-muted-foreground truncate min-w-0">{isSource ? "→" : "←"} {otherNode?.label ?? otherId}</div>
            })}
            {nodeEdges.length > 8 && <div className="text-muted-foreground">+{nodeEdges.length - 8}</div>}
          </div>
        )
      })()}
      <button type="button" data-testid="graph-jump-to-editor" className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent" title={t("graph.jumpToEditor", { defaultValue: "跳到正文" })} onClick={() => props.onJumpToEditor(contextNode.id)}>
        <ArrowRight className="h-3.5 w-3.5 shrink-0" />{t("graph.jumpToEditor", { defaultValue: "跳到正文" })}
      </button>
      <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent" onClick={() => props.onOpenProfilePage(contextNode)}>
        <FileText className="h-3.5 w-3.5 shrink-0" />{t("graph.editRealProfilePage")}
      </button>
      <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent" title={t("graph.setAsFocusHint", { defaultValue: "之后点击任意节点也会切换焦点" })} onClick={() => props.onSetFocus(contextNode.id)}>
        <Crosshair className="h-3.5 w-3.5 shrink-0" />{t("graph.setAsFocus", { defaultValue: "设为焦点" })}
      </button>
      <button type="button" data-testid="graph-batch-extract" className="flex w-full items-center gap-2 border-t px-3 py-2 text-left hover:bg-accent" title={t("extract.batchEntry")} onClick={() => props.onBatchExtract(parseChapterNumber(contextNode))}>
        <Network className="h-3.5 w-3.5 shrink-0" />{t("extract.batchEntry")}
      </button>
      <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent" onClick={() => props.onHideNode(contextNode.id)}>
        <EyeOff className="h-3.5 w-3.5 shrink-0" />{t("graph.hideThisNode")}
      </button>
    </div>
  )
}

interface GraphInsightsOverlayProps {
  showInsights: boolean
  surprisingConns: SurprisingConnection[]
  knowledgeGaps: KnowledgeGap[]
  dismissedInsights: Set<string>
  highlightedNodes: Set<string>
  onClose: () => void
  onDismissInsight: (key: string, wasActive: boolean) => void
  onHighlightNodes: (next: Set<string>) => void
}

function GraphInsightsOverlay(props: GraphInsightsOverlayProps) {
  return (
    /* v8 ignore start */
    props.showInsights ? (
      <GraphInsightsPanel
        surprisingConns={props.surprisingConns}
        knowledgeGaps={props.knowledgeGaps}
        dismissedInsights={props.dismissedInsights}
        highlightedNodes={props.highlightedNodes}
        onClose={props.onClose}
        onDismissConnection={(key, wasActive) => {
          props.onDismissInsight(key, wasActive)
        }}
        onHighlightNodes={props.onHighlightNodes}
      />
    ) : null
    /* v8 ignore stop */
  )
}

function useGraphViewUiState() {
  const [showInsights, setShowInsights] = useState(false)
  const [inspectorNodeId, setInspectorNodeId] = useState<string | null>(null)
  const [orphanHighlight, setOrphanHighlight] = useState(false)
  const [dismissedInsights, setDismissedInsights] = useState<Set<string>>(new Set())
  const [sigmaKey, setSigmaKey] = useState(0)
  const [legendCollapsed, setLegendCollapsed] = useState(false)
  const [filters, setFilters] = useState<GraphFilterState>(() => ({
    ...DEFAULT_GRAPH_FILTERS,
    hiddenTypes: new Set(),
    hiddenNodeIds: new Set(),
  }))
  const [nodeMenu, setNodeMenu] = useState<{ nodeId: string; x: number; y: number } | null>(null)
  const [batchScope, setBatchScope] = useState<{ chapter: number | null } | null>(null)
  const [focusNodeId, setFocusNodeId] = useState<string | null>(null)
  const [layoutPreset, setLayoutPreset] = useState<GraphLayoutPresetKey>(DEFAULT_LAYOUT_PRESET)
  const [focusDepth, setFocusDepth] = useState<GraphDepthValue>(1)
  const [focusOverride, setFocusOverride] = useState<boolean | null>(null)
  const [maxChapter, setMaxChapter] = useState<number | null>(null)
  const [customClusterAssignments, setCustomClusterAssignments] = useState<Map<string, number> | null>(null)
  const [extraExpandedIds, setExtraExpandedIds] = useState<Set<string>>(() => new Set())
  const graphRootRef = useRef<HTMLDivElement>(null)
  const graphContainerRef = useRef<HTMLDivElement>(null)
  return {
    showInsights, setShowInsights, inspectorNodeId, setInspectorNodeId,
    orphanHighlight, setOrphanHighlight, dismissedInsights, setDismissedInsights,
    sigmaKey, setSigmaKey, legendCollapsed, setLegendCollapsed,
    filters, setFilters, nodeMenu, setNodeMenu, batchScope, setBatchScope,
    focusNodeId, setFocusNodeId, layoutPreset, setLayoutPreset,
    focusDepth, setFocusDepth, focusOverride, setFocusOverride, maxChapter, setMaxChapter,
    customClusterAssignments, setCustomClusterAssignments, extraExpandedIds, setExtraExpandedIds,
    graphRootRef, graphContainerRef,
  }
}

function useGraphViewControllerBundle(t: TFunction, tRef: RefObject<TFunction>) {
  const store = useGraphStoreBindings()
  const {
    novelMode, project, dataVersion, setSelectedFile, setFileContent,
    setPendingEditorHighlight, setActiveView, bumpDataVersion,
    displayMode, graphMode, labelDisplayMode, edgeColorHex, edgeStrengthPercent, edgeStyle,
    edgeLabelsAlwaysVisible, themeColorsRef, setGraphStats, setRefreshGraph,
  } = store

  const ui = useGraphViewUiState()
  const dashboardHiddenTypes = useDashboardHiddenTypes()
  const foreshadowingStore = useForeshadowingTracker(project)
  const nodeTypeLabels = useNodeTypeLabels(novelMode, t)
  useCanvasPreferenceSync({ labelDisplayMode, edgeColorHex, edgeStrengthPercent, edgeStyle })

  const loader = useGraphDataLoader({ project, dataVersion, setRefreshGraph, tRef })
  const nav = useGraphNodeNavigation({
    nodes: loader.nodes, setSelectedFile, setFileContent, setPendingEditorHighlight,
    setActiveView, setFocusNodeId: ui.setFocusNodeId, setInspectorNodeId: ui.setInspectorNodeId,
    setOrphanHighlight: ui.setOrphanHighlight,
  })
  const edit = useGraphSearchAndEditing({
    project, nodes: loader.nodes, t, focusCamera: nav.focusCamera, openNodeFile: nav.openNodeFile,
    setFocusNodeId: ui.setFocusNodeId, setInspectorNodeId: ui.setInspectorNodeId,
    setHighlightedNodes: nav.setHighlightedNodes, setOrphanHighlight: ui.setOrphanHighlight,
    setNodeMenu: ui.setNodeMenu, setError: loader.setError,
    setSelectedFile, setFileContent, setActiveView, bumpDataVersion,
  })

  const { setHighlightedNodes } = nav
  const { setNodeMenu, setSigmaKey } = ui
  useEffect(() => {
    setHighlightedNodes(new Set())
    setNodeMenu(null)
    setSigmaKey((current) => current + 1)
  }, [graphMode, setHighlightedNodes, setNodeMenu, setSigmaKey])

  const effectiveFilters = useMemo(
    () => computeEffectiveGraphFilters(ui.filters, graphMode, dashboardHiddenTypes),
    [ui.filters, graphMode, dashboardHiddenTypes],
  )
  const derived = useGraphDisplayData({
    nodes: loader.nodes, edges: loader.edges, effectiveFilters, maxChapter: ui.maxChapter,
    focusOverride: ui.focusOverride, focusNodeId: ui.focusNodeId, displayMode,
    focusDepth: ui.focusDepth, inspectorNodeId: ui.inspectorNodeId, foreshadowingStore,
    communityOverrides: ui.customClusterAssignments, extraExpandedNodeIds: ui.extraExpandedIds,
  })
  const nmem = useGraphNmemStudio({
    projectPath: project?.path ?? "",
    nodes: loader.nodes, edges: loader.edges,
    displayNodes: derived.displayNodes, displayEdges: derived.displayEdges,
    baseCommunities: loader.communities, focusNodeId: derived.focusNode?.id ?? ui.focusNodeId,
    inspectorNodeId: ui.inspectorNodeId, displayMode, colorMode: store.colorMode,
    setColorMode: store.setColorMode,
    customClusterAssignments: ui.customClusterAssignments,
    setCustomClusterAssignments: ui.setCustomClusterAssignments,
    setExtraExpandedIds: ui.setExtraExpandedIds,
    setFocusNodeId: ui.setFocusNodeId, setFocusOverride: ui.setFocusOverride,
    setInspectorNodeId: ui.setInspectorNodeId, setHighlightedNodes: nav.setHighlightedNodes,
    setOrphanHighlight: ui.setOrphanHighlight, focusCamera: nav.focusCamera, t,
  })
  const { sigmaSettings, visualSettings } = useStableSigmaSettings({
    edgeCount: derived.displayEdges.length, nodeCount: loader.nodes.length,
    edgeColorHex, edgeStyle, edgeLabelsAlwaysVisible, labelDisplayMode, themeColorsRef,
  })
  const interop = useGraphCanvasInterop({
    project, nodes: loader.nodes, edges: loader.edges,
    displayNodes: derived.displayNodes, displayEdges: derived.displayEdges,
    communities: nmem.effectiveCommunities, t,
    setNodes: loader.setNodes, setEdges: loader.setEdges,
    setSurprisingConns: loader.setSurprisingConns, setKnowledgeGaps: loader.setKnowledgeGaps,
  })

  useEffect(() => {
    if (ui.orphanHighlight) setHighlightedNodes(new Set(derived.orphanNodeIds))
  }, [ui.orphanHighlight, derived.orphanNodeIds, setHighlightedNodes])
  useEffect(() => {
    setGraphStats({
      nodeCount: loader.nodes.length, edgeCount: loader.edges.length,
      hiddenCount: derived.hiddenCount, filteredNodeCount: derived.displayNodes.length,
      filteredEdgeCount: derived.renderableEdgeCount,
    })
  }, [loader.nodes.length, loader.edges.length, derived.hiddenCount, derived.displayNodes.length, derived.renderableEdgeCount, setGraphStats])

  const handleNodeContextMenu = useCallback((nodeId: string, x: number, y: number) => {
    if (!nodeId) { setNodeMenu(null); return }
    const rect = ui.graphContainerRef.current?.getBoundingClientRect()
    setNodeMenu({ nodeId, x: rect ? x - rect.left : x, y: rect ? y - rect.top : y })
  }, [setNodeMenu, ui.graphContainerRef])

  return { store, ui, nodeTypeLabels, loader, nav, edit, effectiveFilters, derived, nmem, sigmaSettings, visualSettings, interop, handleNodeContextMenu }
}

type GraphControllerBundle = ReturnType<typeof useGraphViewControllerBundle>

function GraphCanvasWorkspace({
  bundle,
  projectPath,
  searchVisible,
  onCanvasNodeClick,
  onTopSearchSelect,
  onWorkbenchSelectNode,
  onStageEmptyClick,
}: {
  bundle: GraphControllerBundle
  projectPath: string
  searchVisible: boolean
  onCanvasNodeClick: (nodeId: string) => void
  onTopSearchSelect: (nodeId: string) => void
  onWorkbenchSelectNode: (nodeId: string) => void
  onStageEmptyClick: () => void
}) {
  const { store, ui, nodeTypeLabels, loader, nav, edit, effectiveFilters, derived, nmem, sigmaSettings, visualSettings, handleNodeContextMenu } = bundle
  const {
    novelMode, setActiveView, colorMode, displayMode, graphMode,
    labelDisplayMode, edgeColorHex, edgeStrengthPercent, edgeStyle,
    edgeLabelsAlwaysVisible, isDarkTheme, themeColorsRef, showFilters, setShowFilters,
  } = store
  const modePreset = GRAPH_MODE_PRESETS[graphMode]
  const contextNode = ui.nodeMenu ? loader.nodes.find((node) => node.id === ui.nodeMenu?.nodeId) : null

  return (
    <div
      ref={ui.graphContainerRef}
      className="relative flex-1 min-w-0 overflow-hidden bg-background"
      onContextMenu={(e) => e.preventDefault()}
      onClick={() => ui.setNodeMenu(null)}
    >
      {searchVisible && (
        <GraphFrostedCanvasBar
          focusActive={derived.focusActive}
          focusNode={derived.focusNode}
          canStepBack={nmem.trailHistory.length > 0}
          selectedMultiCount={nmem.selectedMultiIds.length}
          showBubbles={nmem.showBubbles}
          interactionMode={nmem.interactionMode}
          hasActivePath={Boolean(nmem.shortestPath?.found)}
          hasSelectedNode={Boolean(ui.inspectorNodeId || derived.focusNode)}
          isFullscreen={nmem.isFullscreen}
          onStepBack={() => nmem.handleStepBack((id) => nav.handleInspectorSelectNode(id))}
          onClearMultiSelect={nmem.handleClearMultiSelect}
          onClearPath={nmem.handleClearShortestPath}
          onToggleBubbles={() => nmem.setShowBubbles((v) => !v)}
          onChangeInteractionMode={nmem.setInteractionMode}
          onExpandSelectedNeighbors={() => {
            const target = ui.inspectorNodeId ?? derived.focusNode?.id
            if (target) nmem.handleExpandNeighbors(target)
          }}
          onRecenterCamera={nmem.triggerRecenter}
          onToggleFullscreen={() => nmem.handleToggleFullscreen(ui.graphRootRef.current)}
        />
      )}
      <GraphCanvasStage
        useTopWorkbenchChrome={searchVisible}
        displayMode={displayMode} filteredNodes={derived.filteredGraph.nodes} filteredEdges={derived.filteredGraph.edges}
        editingNode={edit.editingNode} editingPath={edit.editingPath} editingContent={edit.editingContent}
        editStatus={edit.editStatus} savingNode={edit.savingNode} onEditNode={edit.handleEditNode}
        onChangeEditingContent={edit.setEditingContent} onSaveNodeEdit={() => void edit.handleSaveNodeEdit()}
        onCancelNodeEdit={edit.handleCancelNodeEdit} graphMindMap={derived.graphMindMap}
        sigmaKey={ui.sigmaKey} edgeStyle={edgeStyle} sigmaSettings={sigmaSettings}
        themeColorsRef={themeColorsRef} isDarkTheme={isDarkTheme}
        displayNodes={derived.displayNodes} displayEdges={derived.displayEdges} layoutPreset={ui.layoutPreset}
        colorMode={colorMode} novelMode={novelMode} graphMode={graphMode} labelDisplayMode={labelDisplayMode}
        edgeColorHex={edgeColorHex} edgeStrengthPercent={edgeStrengthPercent}
        edgeLabelsAlwaysVisible={edgeLabelsAlwaysVisible} visualSettings={visualSettings}
        foreshadowingStatusMap={derived.foreshadowingStatusMap} onLayoutSettled={nav.handleLayoutSettled}
        onNodeClick={onCanvasNodeClick} onNodeCtrlClick={nmem.handleCtrlToggleMultiSelect}
        onNodeDoubleClick={nav.handleNodeDoubleClick} onNodeContextMenu={handleNodeContextMenu}
        onNodeHover={nmem.emitNodeHover} onStageClick={onStageEmptyClick}
        highlightedNodes={nav.highlightedNodes} inspectorNodeId={ui.inspectorNodeId}
        cameraFocus={nav.cameraFocus} layoutSignal={nav.layoutSignal} inspectorNode={derived.inspectorNode}
        nodes={loader.nodes} edges={loader.edges} onInspectorSelectNode={onWorkbenchSelectNode}
        timelineNodes={derived.timelineGraph.nodes}
        onOpenNodeFileAndSwitchWiki={(target) => { void nav.openNodeFile(target).then(() => setActiveView("wiki")).catch((err) => { console.error("Failed to open wiki page:", err) }) }}
        onCloseInspector={() => ui.setInspectorNodeId(null)} nodeTypeLabels={nodeTypeLabels}
        displayNodeIdSet={derived.displayNodeIdSet} searchVisible={searchVisible}
        onSearchSelectNode={onTopSearchSelect} batchScope={ui.batchScope} projectPath={projectPath}
        onCloseBatchScope={() => ui.setBatchScope(null)} typeCounts={derived.typeCounts}
        communities={nmem.effectiveCommunities}
        hiddenTypes={ui.filters.hiddenTypes} orphanHighlight={ui.orphanHighlight} orphanNodeIds={derived.orphanNodeIds}
        legendCollapsed={ui.legendCollapsed} onToggleLegendCollapsed={() => ui.setLegendCollapsed((v) => !v)}
        onShowAllTypes={() => ui.setFilters((prev) => ({ ...prev, hiddenTypes: new Set() }))}
        onToggleOrphan={() => { ui.setOrphanHighlight(!ui.orphanHighlight); nav.setHighlightedNodes(ui.orphanHighlight ? new Set() : new Set(derived.orphanNodeIds)) }}
        onToggleType={(type) => ui.setFilters((prev) => { const next = new Set(prev.hiddenTypes); if (next.has(type)) next.delete(type); else next.add(type); return { ...prev, hiddenTypes: next } })}
        onSelectCommunity={(memberIds, isActive, communityId) => {
          if (ui.orphanHighlight) ui.setOrphanHighlight(false)
          nmem.setActiveCommunityId(isActive ? null : (communityId ?? null))
          nav.setHighlightedNodes(isActive ? new Set() : new Set(memberIds))
        }}
        showBubbles={nmem.showBubbles} activeCommunityId={nmem.activeCommunityId}
        lassoActive={nmem.lassoActive} recenterSignal={nmem.recenterSignal}
        pageRankScores={nmem.pageRankScoreMap} pageRankResult={nmem.pageRankResult}
        scaleByPageRank={nmem.scaleByPageRank} pathEdgeKeys={nmem.pathEdgeKeySet}
        hoverChannel={nmem.hoverChannel} hoverSuppressed={Boolean(edit.editingNode || ui.nodeMenu)}
        focusActive={derived.focusActive} hopsMap={nmem.hopsMap}
        onLassoSelectNodes={nmem.handleLassoSelect}
      />
      {derived.chapterRange && displayMode === "graph" && (
        <GraphChapterTimelineBar chapterRange={derived.chapterRange} maxChapter={ui.maxChapter} onChangeMaxChapter={ui.setMaxChapter} />
      )}
      {!showFilters && displayMode === "graph" && setShowFilters && (
        <GraphFilterCanvasTogglePill
          searchVisible={searchVisible} filters={ui.filters} modeControlsIsolated={modePreset.hideIsolated}
          displayNodeCount={derived.displayNodes.length} displayEdgeCount={derived.displayEdges.length}
          onOpen={() => setShowFilters(true)}
        />
      )}
      {showFilters && (
        <GraphInteractiveFilterPanel
          searchVisible={searchVisible} graphMode={graphMode}
          modeControlsStructural={modePreset.hideStructural} modeControlsIsolated={modePreset.hideIsolated}
          filters={ui.filters} effectiveFilters={effectiveFilters} layoutPreset={ui.layoutPreset}
          nodeTypeLabels={nodeTypeLabels} typeCounts={derived.typeCounts} nodes={loader.nodes} edges={loader.edges}
          displayNodeCount={derived.displayNodes.length} displayEdgeCount={derived.displayEdges.length}
          totalEdgeCount={loader.edges.length} omittedEdgeCount={derived.neighborhood?.omittedEdgeCount ?? 0}
          onResetFilters={() => {
            ui.setFilters({ ...DEFAULT_GRAPH_FILTERS, hiddenTypes: new Set(), hiddenNodeIds: new Set(), hiddenRelations: undefined, minLinks: undefined })
            ui.setNodeMenu(null)
          }}
          onChangeFilters={ui.setFilters} onChangeLayoutPreset={ui.setLayoutPreset}
          onClose={setShowFilters ? () => setShowFilters(false) : undefined}
        />
      )}
      {ui.nodeMenu && contextNode && (
        <GraphNodeContextMenu
          contextNode={contextNode} x={ui.nodeMenu.x} y={ui.nodeMenu.y} novelMode={novelMode}
          nodes={loader.nodes} edges={loader.edges}
          onJumpToEditor={(nodeId) => { ui.setNodeMenu(null); void nav.handleNodeDoubleClick(nodeId) }}
          onOpenProfilePage={(node) => void edit.handleOpenNodeProfilePage(node)}
          onSetFocus={(nodeId) => { ui.setFocusNodeId(nodeId); ui.setFocusOverride(true); ui.setNodeMenu(null) }}
          onBatchExtract={(chapter) => { ui.setBatchScope({ chapter }); ui.setNodeMenu(null) }}
          onHideNode={(nodeId) => { ui.setFilters((prev) => ({ ...prev, hiddenNodeIds: new Set([...prev.hiddenNodeIds, nodeId]) })); ui.setNodeMenu(null) }}
        />
      )}
    </div>
  )
}

function GraphRightWorkbenchHost({
  bundle,
  projectPath,
  t,
  onSelectNode,
}: {
  bundle: GraphControllerBundle
  projectPath: string
  t: TFunction
  onSelectNode: (nodeId: string) => void
}) {
  const { store, ui, nodeTypeLabels, loader, nav, derived, nmem } = bundle
  return (
    <GraphRightWorkbench
      open={nmem.rightPanelOpen}
      activeTab={nmem.rightTab}
      isDarkTheme={store.isDarkTheme}
      projectPath={projectPath}
      inspectorNode={derived.inspectorNode}
      selectedNodeIds={nmem.selectedMultiIds}
      nodes={loader.nodes}
      edges={loader.edges}
      communities={nmem.effectiveCommunities}
      nodeTypeLabels={nodeTypeLabels}
      visibleNodeIds={derived.displayNodeIdSet}
      pageRankResult={nmem.pageRankResult}
      louvainResolution={nmem.louvainResolution}
      hasCustomClustering={nmem.hasCustomClustering}
      showBubbles={nmem.showBubbles}
      colorByCommunity={nmem.colorByCommunity}
      activeCommunityId={nmem.activeCommunityId}
      scaleByPageRank={nmem.scaleByPageRank}
      pathStartId={nmem.pathStartId}
      pathEndId={nmem.pathEndId}
      shortestPath={nmem.shortestPath}
      surprisingConns={loader.surprisingConns}
      knowledgeGaps={loader.knowledgeGaps}
      connectModalOpen={nmem.connectModalOpen}
      onChangeTab={nmem.setRightTab}
      onSelectNode={onSelectNode}
      onOpenWiki={(path) => {
        // 章节时间轴防剧透契约（graph-view.spec.tsx）：仅允许打开当前时间轴窗口内可见节点的 Wiki 档案
        const target = derived.timelineGraph.nodes.find((n) => n.path === path)
        if (target) {
          void nav.openNodeFile(target).then(() => store.setActiveView("wiki")).catch((err) => {
            console.error("Failed to open wiki page:", err)
          })
        }
      }}
      onCloseInspector={() => {
        nmem.setConnectModalOpen(false)
        ui.setInspectorNodeId(null)
      }}
      onExpandNeighbors={nmem.handleExpandNeighbors}
      onOpenConnectModal={() => nmem.setConnectModalOpen(true)}
      onCloseConnectModal={() => nmem.setConnectModalOpen(false)}
      onConnectedRelation={({ targetNode, alreadyExists }) => {
        nmem.setConnectModalOpen(false)
        if (alreadyExists) {
          toast.info(t("graph.nmem.connectAlreadyExists", { target: targetNode.label }))
        } else {
          toast.success(t("graph.nmem.connectSuccess", { target: targetNode.label }))
          store.bumpDataVersion()
        }
      }}
      onFindPathFromNode={nmem.handleFindPathFromNode}
      onFindPathBetweenSelected={nmem.handleFindPathBetweenSelected}
      onClearMultiSelect={nmem.handleClearMultiSelect}
      onSelectCommunityCluster={nmem.handleSelectCommunityCluster}
      onChangeResolution={nmem.setLouvainResolution}
      onComputeClustering={nmem.handleComputeClustering}
      onClearClustering={nmem.handleClearClustering}
      onToggleShowBubbles={() => nmem.setShowBubbles((v) => !v)}
      onToggleColorByCommunity={nmem.toggleColorByCommunity}
      onComputePageRank={nmem.handleComputePageRank}
      onClearPageRank={nmem.handleClearPageRank}
      onToggleScaleByPageRank={() => nmem.setScaleByPageRank((v) => !v)}
      onChangePathStart={nmem.setPathStartId}
      onChangePathEnd={nmem.setPathEndId}
      onComputeShortestPath={() => nmem.runPathSearch(nmem.pathStartId, nmem.pathEndId)}
      onClearShortestPath={nmem.handleClearShortestPath}
      onHighlightNodeIds={(ids) => {
        ui.setOrphanHighlight(false)
        nav.setHighlightedNodes(ids)
      }}
      onHideNode={(nodeId) => {
        ui.setFilters((prev) => ({ ...prev, hiddenNodeIds: new Set([...prev.hiddenNodeIds, nodeId]) }))
        ui.setInspectorNodeId(null)
      }}
    />
  )
}

export function GraphView() {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const bundle = useGraphViewControllerBundle(t, tRef)
  const { store, ui, loader, nav, edit, derived, nmem, interop } = bundle
  const { novelMode, project, setActiveView, displayMode } = store
  const {
    pushTrailNode, setSelectedMultiIds, setConnectModalOpen, setRightPanelOpen, setRightTab,
  } = nmem
  const { handleNodeClick, handleInspectorSelectNode, handleStageClick } = nav
  const { handleSearchSelectNode } = edit
  const currentInspectorNodeId = ui.inspectorNodeId

  const beginNodeInspection = useCallback((nodeId: string) => {
    pushTrailNode(currentInspectorNodeId, nodeId)
    setSelectedMultiIds([])
    setConnectModalOpen(false)
    setRightPanelOpen(true)
    setRightTab("inspection")
  }, [currentInspectorNodeId, pushTrailNode, setConnectModalOpen, setRightPanelOpen, setRightTab, setSelectedMultiIds])

  const handleCanvasNodeClick = useCallback((nodeId: string) => {
    beginNodeInspection(nodeId)
    void handleNodeClick(nodeId)
  }, [beginNodeInspection, handleNodeClick])

  const handleTopSearchSelect = useCallback((nodeId: string) => {
    beginNodeInspection(nodeId)
    handleSearchSelectNode(nodeId)
  }, [beginNodeInspection, handleSearchSelectNode])

  const handleWorkbenchSelectNode = useCallback((nodeId: string) => {
    beginNodeInspection(nodeId)
    handleInspectorSelectNode(nodeId)
  }, [beginNodeInspection, handleInspectorSelectNode])

  const handleStageEmptyClick = useCallback(() => {
    setConnectModalOpen(false)
    handleStageClick()
  }, [handleStageClick, setConnectModalOpen])

  if (!project || loader.loading || loader.error || loader.nodes.length === 0) {
    return (
      <GraphEmptyStateView
        hasProject={Boolean(project)} loading={loader.loading} error={loader.error}
        nodeCount={loader.nodes.length} novelMode={novelMode}
        onRetry={loader.loadGraph} onGoToSources={() => setActiveView("sources")}
      />
    )
  }

  const searchVisible = displayMode === "graph"
  const fallbackFullscreen =
    nmem.isFullscreen && (typeof document === "undefined" || !document.fullscreenElement)

  return (
    <div
      ref={ui.graphRootRef}
      className={
        fallbackFullscreen
          ? "fixed inset-0 z-50 flex flex-col bg-background"
          : "relative flex h-full flex-col bg-background"
      }
    >
      <GraphTopSearchBar
        searchVisible={searchVisible}
        timelineNodes={derived.timelineGraph.nodes}
        displayNodeCount={derived.displayNodes.length}
        displayEdgeCount={derived.renderableEdgeCount}
        totalNodeCount={loader.nodes.length}
        totalEdgeCount={loader.edges.length}
        focusActive={derived.focusActive}
        focusDepth={ui.focusDepth}
        rightPanelOpen={nmem.rightPanelOpen}
        onSearchSelectNode={handleTopSearchSelect}
        onSelectDepth={ui.setFocusDepth}
        onEnableFocus={() => ui.setFocusOverride(true)}
        onShowFullGraph={() => ui.setFocusOverride(false)}
        onToggleRightPanel={() => nmem.setRightPanelOpen((v) => !v)}
      />
      <GraphCanvasInteropBar
        importOpen={interop.canvasImportOpen} importText={interop.canvasImportText}
        importError={interop.canvasImportError} importPreview={interop.canvasImportPreview}
        onExportCanvas={() => void interop.handleExportCanvas()}
        onToggleImport={() => interop.setCanvasImportOpen((v) => !v)}
        onChangeImportText={interop.setCanvasImportText}
        onPickImportFile={() => void interop.handlePickCanvasFile()}
        onParsePreview={interop.handleParseCanvasPreview}
        onConfirmMerge={interop.handleConfirmCanvasMerge}
        onCancelImport={() => { interop.setCanvasImportOpen(false); interop.setCanvasImportPreview(null); interop.setCanvasImportError(null) }}
      />
      <div className="flex flex-1 min-h-0">
        <GraphCanvasWorkspace
          bundle={bundle}
          projectPath={project.path}
          searchVisible={searchVisible}
          onCanvasNodeClick={handleCanvasNodeClick}
          onTopSearchSelect={handleTopSearchSelect}
          onWorkbenchSelectNode={handleWorkbenchSelectNode}
          onStageEmptyClick={handleStageEmptyClick}
        />
        {searchVisible && (
          <GraphRightWorkbenchHost
            bundle={bundle}
            projectPath={project.path}
            t={t}
            onSelectNode={handleWorkbenchSelectNode}
          />
        )}
        <GraphInsightsOverlay
          showInsights={ui.showInsights} surprisingConns={loader.surprisingConns} knowledgeGaps={loader.knowledgeGaps}
          dismissedInsights={ui.dismissedInsights} highlightedNodes={nav.highlightedNodes}
          onClose={() => { ui.setShowInsights(false); nav.setHighlightedNodes(new Set()) }}
          onDismissInsight={(key, wasActive) => {
            ui.setDismissedInsights((prev) => new Set([...prev, key]))
            /* v8 ignore next */
            if (wasActive) nav.setHighlightedNodes(new Set())
          }}
          onHighlightNodes={nav.setHighlightedNodes}
        />
      </div>
    </div>
  )
}
