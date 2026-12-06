import { useEffect, useCallback, useMemo, useState, useRef, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import "@react-sigma/core/lib/style.css"
import { Network, Filter, EyeOff, FileText, Crosshair, ArrowRight } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { useWikiStore } from "@/stores/wiki-store"
import { readFile, writeFileAtomic, createDirectory, fileExists } from "@/commands/fs"
import type { GraphEdge, GraphNode } from "@/lib/wiki-graph"
import { buildEditableGraphNodePage } from "@/lib/graph-node-page"
import type { KnowledgeGap, SurprisingConnection } from "@/lib/graph-insights"
import { DEFAULT_GRAPH_FILTERS, type GraphFilterState } from "@/lib/graph-filters"
import { NOVEL_NODE_TYPE_LABELS, loadForeshadowingTracker, type ForeshadowingStore } from "@/lib/novel/memory"
import { DEFAULT_LAYOUT_PRESET, LAYOUT_PRESET_ORDER, type GraphLayoutPresetKey } from "@/lib/graph-layout"
import { GRAPH_MODE_LABELS, GRAPH_MODE_PRESETS, type GraphMode } from "@/lib/graph-mode"
import { formatOperationError } from "@/lib/format-operation-error"
import { NODE_TYPE_COLORS, hexToRgba } from "@/lib/graph-style"
import { toErrorMessage } from "@/lib/utils"
import { GraphInsightsPanel } from "./graph-insights-panel"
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
  GraphFocusStatusBar,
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

interface GraphFilterPanelProps {
  searchVisible: boolean
  graphMode: GraphMode
  modeControlsStructural: boolean
  modeControlsIsolated: boolean
  filters: GraphFilterState
  effectiveFilters: GraphFilterState
  layoutPreset: GraphLayoutPresetKey
  nodeTypeLabels: Record<string, string>
  typeCounts: Record<string, number>
  nodes: GraphNode[]
  displayNodeCount: number
  displayEdgeCount: number
  totalEdgeCount: number
  omittedEdgeCount: number
  onResetFilters: () => void
  onChangeFilters: Dispatch<SetStateAction<GraphFilterState>>
  onChangeLayoutPreset: (preset: GraphLayoutPresetKey) => void
}

function GraphFilterPanel(props: GraphFilterPanelProps) {
  const { t } = useTranslation()
  const {
    searchVisible, graphMode, modeControlsStructural, modeControlsIsolated, filters,
    effectiveFilters, layoutPreset, nodeTypeLabels, typeCounts, nodes,
    displayNodeCount, displayEdgeCount, totalEdgeCount, omittedEdgeCount,
    onResetFilters, onChangeFilters, onChangeLayoutPreset,
  } = props
  return (
    <div className={`absolute ${searchVisible ? "top-14" : "top-3"} left-3 w-72 rounded-lg border bg-background/95 p-3 text-xs elevation-3 backdrop-blur-sm`}>
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <Filter className="h-3.5 w-3.5 shrink-0" />{t("graph.graphFilters")}
        </div>
        <Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={onResetFilters}>{t("graph.reset")}</Button>
      </div>
      <div className="space-y-3">
        <div className="space-y-1.5">
          <div className="font-medium text-muted-foreground">{t("graph.quickFilters")}</div>
          {/* v8 ignore start */}
          <label className={`flex items-center gap-2 ${modeControlsStructural ? "opacity-50 cursor-not-allowed" : ""}`}>
            <input type="checkbox" checked={effectiveFilters.hideStructural} disabled={modeControlsStructural} onChange={(e) => onChangeFilters((prev) => ({ ...prev, hideStructural: e.target.checked }))} />
            <span>{t("graph.hideIndexOverview")}</span>
            {modeControlsStructural && <span className="text-xs text-muted-foreground">({t("novel.graph.modeControlHint", { mode: t(`novel.graph.modeLabels.${graphMode}`, { defaultValue: GRAPH_MODE_LABELS[graphMode] }) })})</span>}
          </label>
          {/* v8 ignore stop */}
          {/* v8 ignore start */}
          <label className={`flex items-center gap-2 ${modeControlsIsolated ? "opacity-50 cursor-not-allowed" : ""}`}>
            <input type="checkbox" checked={effectiveFilters.hideIsolated} disabled={modeControlsIsolated} onChange={(e) => onChangeFilters((prev) => ({ ...prev, hideIsolated: e.target.checked }))} />
            <span>{t("graph.hideIsolated")}</span>
            {modeControlsIsolated && <span className="text-xs text-muted-foreground">({t("novel.graph.modeControlHint", { mode: t(`novel.graph.modeLabels.${graphMode}`, { defaultValue: GRAPH_MODE_LABELS[graphMode] }) })})</span>}
          </label>
          {/* v8 ignore stop */}
        </div>
        <div className="space-y-1.5">
          <div className="font-medium text-muted-foreground">{t("graph.layoutPreset.label", { defaultValue: "布局预设" })}</div>
          <div className="flex items-center gap-1 rounded-lg bg-muted p-0.5" role="group" aria-label={t("graph.layoutPreset.label", { defaultValue: "布局预设" })}>
            {LAYOUT_PRESET_ORDER.map((preset) => (
              <button key={preset} type="button" data-testid={`layout-preset-${preset}`} className={`flex-1 rounded-md px-2 py-1 ${layoutPreset === preset ? "bg-background font-medium text-foreground elevation-1" : "text-muted-foreground hover:text-foreground"}`} aria-pressed={layoutPreset === preset} onClick={() => onChangeLayoutPreset(preset)}>
                {t(`graph.layoutPreset.${preset}`, { defaultValue: preset })}
              </button>
            ))}
          </div>
        </div>
        <div className="space-y-1.5">
          <div className="font-medium text-muted-foreground">{t("graph.maxLinks")}</div>
          <div className="flex items-center gap-2">
            <input
              type="number" min={0} className="h-7 w-20 rounded border bg-background px-2 text-xs"
              value={filters.maxLinks ?? ""}
              onChange={(e) => {
                const raw = e.target.value.trim()
                const value = Number(raw)
                onChangeFilters((prev) => ({ ...prev, maxLinks: raw === "" || !Number.isFinite(value) ? undefined : Math.max(0, value) }))
              }}
              placeholder={t("graph.allPlaceholder")}
            />
            <span className="text-muted-foreground">{t("graph.maxLinksHint")}</span>
          </div>
        </div>
        <div className="space-y-1.5">
          <div className="font-medium text-muted-foreground">{t("graph.nodeTypes")}</div>
          <div className="grid grid-cols-2 gap-1">
            {Object.entries(nodeTypeLabels).filter(([type]) => (typeCounts[type] ?? 0) > 0).map(([type, label]) => (
              <label key={type} className="flex min-w-0 items-center gap-1.5">
                <input
                  type="checkbox" className="shrink-0" checked={!filters.hiddenTypes.has(type)}
                  onChange={(e) => onChangeFilters((prev) => {
                    const next = new Set(prev.hiddenTypes)
                    if (e.target.checked) next.delete(type)
                    else next.add(type)
                    return { ...prev, hiddenTypes: next }
                  })}
                />
                <span className="truncate min-w-0">{label}</span>
                <span className="text-muted-foreground shrink-0 ml-auto">{typeCounts[type]}</span>
              </label>
            ))}
          </div>
        </div>
        {filters.hiddenNodeIds.size > 0 && (
          <div className="space-y-1.5">
            <div className="font-medium text-muted-foreground">{t("graph.hiddenNodes")}</div>
            <div className="max-h-24 space-y-1 overflow-y-auto">
              {[...filters.hiddenNodeIds].map((nodeId) => {
                const node = nodes.find((n) => n.id === nodeId)
                return (
                  <div key={nodeId} className="flex items-center justify-between gap-2 rounded bg-muted/50 px-2 py-1 min-w-0">
                    <span className="truncate min-w-0">{node?.label ?? nodeId}</span>
                    <button type="button" className="text-muted-foreground hover:text-foreground shrink-0" onClick={() => onChangeFilters((prev) => { const next = new Set(prev.hiddenNodeIds); next.delete(nodeId); return { ...prev, hiddenNodeIds: next } })}>
                      {t("graph.show")}
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )}
        <div className="rounded bg-muted/50 px-2 py-1.5 text-muted-foreground">
          {t("graph.showingStats", { pages: displayNodeCount, total: nodes.length, links: displayEdgeCount, totalLinks: totalEdgeCount })}
          {omittedEdgeCount > 0 && (
            <span className="mt-0.5 block">{t("graph.focusOmitted", { count: omittedEdgeCount, defaultValue: `已收起弱连接 ${omittedEdgeCount} 条` })}</span>
          )}
        </div>
      </div>
    </div>
  )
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
  const [focusDepth, setFocusDepth] = useState<1 | 2>(1)
  const [focusOverride, setFocusOverride] = useState<boolean | null>(null)
  const [maxChapter, setMaxChapter] = useState<number | null>(null)
  const graphContainerRef = useRef<HTMLDivElement>(null)
  return {
    showInsights, setShowInsights, inspectorNodeId, setInspectorNodeId,
    orphanHighlight, setOrphanHighlight, dismissedInsights, setDismissedInsights,
    sigmaKey, setSigmaKey, legendCollapsed, setLegendCollapsed,
    filters, setFilters, nodeMenu, setNodeMenu, batchScope, setBatchScope,
    focusNodeId, setFocusNodeId, layoutPreset, setLayoutPreset,
    focusDepth, setFocusDepth, focusOverride, setFocusOverride, maxChapter, setMaxChapter, graphContainerRef,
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
  })
  const { sigmaSettings, visualSettings } = useStableSigmaSettings({
    edgeCount: derived.displayEdges.length, nodeCount: loader.nodes.length,
    edgeColorHex, edgeStyle, edgeLabelsAlwaysVisible, labelDisplayMode, themeColorsRef,
  })
  const interop = useGraphCanvasInterop({
    project, nodes: loader.nodes, edges: loader.edges,
    displayNodes: derived.displayNodes, displayEdges: derived.displayEdges,
    communities: loader.communities, t,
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

  return { store, ui, nodeTypeLabels, loader, nav, edit, effectiveFilters, derived, sigmaSettings, visualSettings, interop, handleNodeContextMenu }
}

export function GraphView() {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const bundle = useGraphViewControllerBundle(t, tRef)
  const { store, ui, nodeTypeLabels, loader, nav, edit, effectiveFilters, derived, sigmaSettings, visualSettings, interop, handleNodeContextMenu } = bundle
  const {
    novelMode, project, setActiveView, colorMode, displayMode, graphMode,
    labelDisplayMode, edgeColorHex, edgeStrengthPercent, edgeStyle,
    edgeLabelsAlwaysVisible, isDarkTheme, themeColorsRef, showFilters,
  } = store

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
  const modePreset = GRAPH_MODE_PRESETS[graphMode]
  const contextNode = ui.nodeMenu ? loader.nodes.find((node) => node.id === ui.nodeMenu?.nodeId) : null

  return (
    <div className="relative flex h-full flex-col">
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
        <div
          ref={ui.graphContainerRef}
          className="relative flex-1 min-w-0 overflow-hidden bg-background"
          onContextMenu={(e) => e.preventDefault()}
          onClick={() => ui.setNodeMenu(null)}
        >
          <GraphCanvasStage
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
            onNodeClick={nav.handleNodeClick} onNodeDoubleClick={nav.handleNodeDoubleClick}
            onNodeContextMenu={handleNodeContextMenu} onStageClick={nav.handleStageClick}
            highlightedNodes={nav.highlightedNodes} inspectorNodeId={ui.inspectorNodeId}
            cameraFocus={nav.cameraFocus} layoutSignal={nav.layoutSignal} inspectorNode={derived.inspectorNode}
            nodes={loader.nodes} edges={loader.edges} onInspectorSelectNode={nav.handleInspectorSelectNode}
            timelineNodes={derived.timelineGraph.nodes}
            onOpenNodeFileAndSwitchWiki={(target) => { void nav.openNodeFile(target).then(() => setActiveView("wiki")).catch((err) => { console.error("Failed to open wiki page:", err) }) }}
            onCloseInspector={() => ui.setInspectorNodeId(null)} nodeTypeLabels={nodeTypeLabels}
            displayNodeIdSet={derived.displayNodeIdSet} searchVisible={searchVisible}
            onSearchSelectNode={edit.handleSearchSelectNode} batchScope={ui.batchScope} projectPath={project.path}
            onCloseBatchScope={() => ui.setBatchScope(null)} typeCounts={derived.typeCounts} communities={loader.communities}
            hiddenTypes={ui.filters.hiddenTypes} orphanHighlight={ui.orphanHighlight} orphanNodeIds={derived.orphanNodeIds}
            legendCollapsed={ui.legendCollapsed} onToggleLegendCollapsed={() => ui.setLegendCollapsed((v) => !v)}
            onShowAllTypes={() => ui.setFilters((prev) => ({ ...prev, hiddenTypes: new Set() }))}
            onToggleOrphan={() => { ui.setOrphanHighlight(!ui.orphanHighlight); nav.setHighlightedNodes(ui.orphanHighlight ? new Set() : new Set(derived.orphanNodeIds)) }}
            onToggleType={(type) => ui.setFilters((prev) => { const next = new Set(prev.hiddenTypes); if (next.has(type)) next.delete(type); else next.add(type); return { ...prev, hiddenTypes: next } })}
            onSelectCommunity={(memberIds, isActive) => { if (ui.orphanHighlight) ui.setOrphanHighlight(false); nav.setHighlightedNodes(isActive ? new Set() : new Set(memberIds)) }}
          />
          {displayMode === "graph" && (!derived.focusActive || (derived.neighborhood && derived.focusNode)) && (
            <GraphFocusStatusBar
              focusActive={derived.focusActive} focusNode={derived.focusNode} hasNeighborhood={Boolean(derived.neighborhood)}
              displayNodeCount={derived.displayNodes.length} timelineNodeCount={derived.timelineGraph.nodes.length}
              focusDepth={ui.focusDepth} onEnableFocus={() => ui.setFocusOverride(true)}
              onSelectDepth={ui.setFocusDepth} onShowFullGraph={() => ui.setFocusOverride(false)}
            />
          )}
          {derived.chapterRange && displayMode === "graph" && (
            <GraphChapterTimelineBar chapterRange={derived.chapterRange} maxChapter={ui.maxChapter} onChangeMaxChapter={ui.setMaxChapter} />
          )}
          {showFilters && (
            <GraphFilterPanel
              searchVisible={searchVisible} graphMode={graphMode}
              modeControlsStructural={modePreset.hideStructural} modeControlsIsolated={modePreset.hideIsolated}
              filters={ui.filters} effectiveFilters={effectiveFilters} layoutPreset={ui.layoutPreset}
              nodeTypeLabels={nodeTypeLabels} typeCounts={derived.typeCounts} nodes={loader.nodes}
              displayNodeCount={derived.displayNodes.length} displayEdgeCount={derived.displayEdges.length}
              totalEdgeCount={loader.edges.length} omittedEdgeCount={derived.neighborhood?.omittedEdgeCount ?? 0}
              onResetFilters={() => { ui.setFilters({ ...DEFAULT_GRAPH_FILTERS, hiddenTypes: new Set(), hiddenNodeIds: new Set() }); ui.setNodeMenu(null) }}
              onChangeFilters={ui.setFilters} onChangeLayoutPreset={ui.setLayoutPreset}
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
