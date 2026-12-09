import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { createDirectory, pickOpen, pickSave, readFile, writeFileAtomic } from "@/commands/fs"
import { buildWikiGraph, type CommunityInfo, type GraphEdge, type GraphNode } from "@/lib/wiki-graph"
import { buildEditableGraphNodePage } from "@/lib/graph-node-page"
import { detectKnowledgeGaps, findSurprisingConnections, type KnowledgeGap, type SurprisingConnection } from "@/lib/graph-insights"
import { normalizePath } from "@/lib/path-utils"
import { DASHBOARD_FILTERS_EVENT, loadDashboardHiddenTypes } from "@/components/novel/dashboard-filter-storage"
import {
  graphToJsonCanvas,
  parseJsonCanvas,
  previewJsonCanvasImport,
  serializeJsonCanvas,
  type JsonCanvasImportPreview,
} from "@/lib/novel/export-kit"
import { formatOperationError } from "@/lib/format-operation-error"
import type { GraphEdgeStyle, GraphLabelDisplayMode } from "@/lib/graph-style"
import { logger, toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"

type WikiState = ReturnType<typeof useWikiStore.getState>

const GRAPH_LABEL_MODE_KEY = "lk-graph-label-display-mode"
const GRAPH_EDGE_COLOR_KEY = "lk-graph-edge-color"
const GRAPH_EDGE_STRENGTH_KEY = "lk-graph-edge-strength-v2"
const GRAPH_EDGE_STYLE_KEY = "lk-graph-edge-style"

/** 同步仪表盘类型过滤偏好（支持自定义事件与跨标签页 storage 同步） */
export function useDashboardHiddenTypes(): ReadonlySet<string> {
  const [dashboardHiddenTypes, setDashboardHiddenTypes] = useState<ReadonlySet<string>>(() => {
    try {
      return loadDashboardHiddenTypes()
    } catch (err) {
      logger.warn("graph-view-controller", "failed to load initial dashboard hidden types, fallback empty", {
        error: toErrorMessage(err),
      })
      return new Set<string>()
    }
  })
  useEffect(() => {
    const syncDashboardHidden = () => {
      try {
        setDashboardHiddenTypes(loadDashboardHiddenTypes())
      } catch (err) {
        logger.warn("graph-view-controller", "failed to sync dashboard hidden types", {
          error: toErrorMessage(err),
        })
      }
    }
    window.addEventListener(DASHBOARD_FILTERS_EVENT, syncDashboardHidden)
    window.addEventListener("storage", syncDashboardHidden)
    return () => {
      window.removeEventListener(DASHBOARD_FILTERS_EVENT, syncDashboardHidden)
      window.removeEventListener("storage", syncDashboardHidden)
    }
  }, [])
  return dashboardHiddenTypes
}

/** 持久化图谱标签/边视觉设置至 localStorage */
export function useCanvasPreferenceSync(params: {
  labelDisplayMode: GraphLabelDisplayMode
  edgeColorHex: string
  edgeStrengthPercent: number
  edgeStyle: GraphEdgeStyle
}): void {
  const { labelDisplayMode, edgeColorHex, edgeStrengthPercent, edgeStyle } = params
  useEffect(() => {
    localStorage.setItem(GRAPH_LABEL_MODE_KEY, labelDisplayMode)
    localStorage.setItem(GRAPH_EDGE_COLOR_KEY, edgeColorHex)
    localStorage.setItem(GRAPH_EDGE_STRENGTH_KEY, String(edgeStrengthPercent))
    localStorage.setItem(GRAPH_EDGE_STYLE_KEY, edgeStyle)
  }, [labelDisplayMode, edgeColorHex, edgeStrengthPercent, edgeStyle])
}

/** 管理图谱异步加载、请求代次守卫、refresh 注册与 dataVersion 自动重载 */
export function useGraphDataLoader(params: {
  project: WikiState["project"]
  dataVersion: number
  setRefreshGraph: WikiState["setRefreshGraph"]
  tRef: RefObject<TFunction>
}) {
  const { project, dataVersion, setRefreshGraph, tRef } = params
  const [nodes, setNodes] = useState<GraphNode[]>([])
  const [edges, setEdges] = useState<GraphEdge[]>([])
  const [communities, setCommunities] = useState<CommunityInfo[]>([])
  const [surprisingConns, setSurprisingConns] = useState<SurprisingConnection[]>([])
  const [knowledgeGaps, setKnowledgeGaps] = useState<KnowledgeGap[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lastLoadedVersion = useRef(-1)
  const loadGraphGenRef = useRef(0)

  const loadGraph = useCallback(async () => {
    if (!project) return
    const gen = ++loadGraphGenRef.current
    setLoading(true)
    setError(null)
    try {
      const result = await buildWikiGraph(normalizePath(project.path))
      if (loadGraphGenRef.current !== gen) return
      setNodes(result.nodes)
      setEdges(result.edges)
      setCommunities(result.communities)
      setSurprisingConns(findSurprisingConnections(result.nodes, result.edges, result.communities))
      setKnowledgeGaps(detectKnowledgeGaps(result.nodes, result.edges, result.communities))
      lastLoadedVersion.current = useWikiStore.getState().dataVersion
    } catch (err) {
      if (loadGraphGenRef.current !== gen) return
      setError(`${tRef.current("graph.buildFailed")}：${toErrorMessage(err)}`)
    } finally {
      if (loadGraphGenRef.current === gen) setLoading(false)
    }
  }, [project, tRef])

  useEffect(() => {
    setRefreshGraph(() => loadGraph)
    return () => setRefreshGraph(null)
  }, [loadGraph, setRefreshGraph])

  useEffect(() => {
    if (dataVersion !== lastLoadedVersion.current) {
      loadGraph()
    }
  }, [loadGraph, dataVersion])

  return {
    nodes, setNodes, edges, setEdges, communities, surprisingConns, setSurprisingConns,
    knowledgeGaps, setKnowledgeGaps, loading, error, setError, loadGraph,
  }
}

export interface UseGraphNodeNavigationParams {
  nodes: GraphNode[]
  setSelectedFile: WikiState["setSelectedFile"]
  setFileContent: WikiState["setFileContent"]
  setPendingEditorHighlight: WikiState["setPendingEditorHighlight"]
  setActiveView: WikiState["setActiveView"]
  setFocusNodeId: Dispatch<SetStateAction<string | null>>
  setInspectorNodeId: Dispatch<SetStateAction<string | null>>
  setOrphanHighlight: Dispatch<SetStateAction<boolean>>
}

/** 管理节点点击打开、双击跳正文、镜头飞入、抽屉选中与孤立高亮互斥 */
export function useGraphNodeNavigation(params: UseGraphNodeNavigationParams) {
  const {
    nodes, setSelectedFile, setFileContent, setPendingEditorHighlight, setActiveView,
    setFocusNodeId, setInspectorNodeId, setOrphanHighlight,
  } = params
  const [cameraFocus, setCameraFocus] = useState<{ nodeId: string; nonce: number } | null>(null)
  const cameraNonceRef = useRef(0)
  const focusCamera = useCallback((nodeId: string) => {
    cameraNonceRef.current += 1
    setCameraFocus({ nodeId, nonce: cameraNonceRef.current })
  }, [])

  const [layoutSignal, setLayoutSignal] = useState(0)
  const handleLayoutSettled = useCallback(() => {
    setLayoutSignal((prev) => prev + 1)
  }, [])

  const [highlightedNodes, setHighlightedNodesState] = useState<Set<string>>(new Set())
  const setHighlightedNodes = useCallback((next: Set<string>) => {
    setHighlightedNodesState(next)
    if (next.size > 0) setInspectorNodeId(null)
  }, [setInspectorNodeId])

  const openNodeFile = useCallback(
    async (node: GraphNode) => {
      const content = await readFile(node.path)
      setSelectedFile(node.path)
      setFileContent(content)
      const heading = content.split("\n").map((line) => line.trim()).find((line) => line.startsWith("#"))
      const anchorText = (heading ? heading.replace(/^#+\s*/, "") : node.label).trim()
      if (anchorText) {
        setPendingEditorHighlight({ path: node.path, text: anchorText, nonce: Date.now() })
      }
    },
    [setSelectedFile, setFileContent, setPendingEditorHighlight],
  )

  const handleNodeClick = useCallback(
    async (nodeId: string) => {
      const node = nodes.find((n) => n.id === nodeId)
      if (!node) return
      setFocusNodeId(nodeId)
      setInspectorNodeId(nodeId)
      setHighlightedNodes(new Set())
      setOrphanHighlight(false)
      try {
        await openNodeFile(node)
      } catch (err) {
        console.error("Failed to open wiki page:", err)
      }
    },
    [nodes, openNodeFile, setFocusNodeId, setHighlightedNodes, setInspectorNodeId, setOrphanHighlight],
  )

  const handleInspectorSelectNode = useCallback(
    (nodeId: string) => {
      focusCamera(nodeId)
      void handleNodeClick(nodeId)
    },
    [focusCamera, handleNodeClick],
  )

  const handleStageClick = useCallback(() => {
    setInspectorNodeId(null)
  }, [setInspectorNodeId])

  const handleNodeDoubleClick = useCallback(
    async (nodeId: string) => {
      const node = nodes.find((n) => n.id === nodeId)
      if (!node) return
      setFocusNodeId(nodeId)
      setInspectorNodeId(null)
      try {
        await openNodeFile(node)
        setActiveView("wiki")
      } catch (err) {
        console.error("Failed to open wiki page:", err)
      }
    },
    [nodes, openNodeFile, setActiveView, setFocusNodeId, setInspectorNodeId],
  )

  return {
    cameraFocus, focusCamera, layoutSignal, handleLayoutSettled,
    highlightedNodes, setHighlightedNodes,
    openNodeFile, handleNodeClick, handleInspectorSelectNode, handleStageClick, handleNodeDoubleClick,
  }
}

/** 原子保存节点编辑后的真实档案页并按需重建向量嵌入 */
export async function saveEditedGraphNodeCore(params: {
  projectPath: string
  editingNode: GraphNode
  editingPath: string
  editingContent: string
  setSelectedFile: WikiState["setSelectedFile"]
  setFileContent: WikiState["setFileContent"]
  bumpDataVersion: WikiState["bumpDataVersion"]
  t: TFunction
}): Promise<string> {
  const { projectPath, editingNode, editingPath, editingContent, setSelectedFile, setFileContent, bumpDataVersion, t } = params
  const dir = editingPath.split(/[/\\]/).slice(0, -1).join("/")
  if (dir) await createDirectory(dir)
  await writeFileAtomic(editingPath, editingContent)
  const page = buildEditableGraphNodePage(projectPath, editingNode)
  const embCfg = useWikiStore.getState().embeddingConfig
  if (embCfg.enabled && embCfg.model) {
    const { embedPage } = await import("@/lib/embedding")
    await embedPage(projectPath, page.pageId, page.title, editingContent, embCfg)
  }
  setSelectedFile(editingPath)
  setFileContent(editingContent)
  bumpDataVersion()
  return embCfg.enabled && embCfg.model ? t("graph.savedRealProfileWithEmbedding") : t("graph.savedRealProfile")
}

export interface UseGraphCanvasInteropParams {
  project: WikiState["project"]
  nodes: GraphNode[]
  edges: GraphEdge[]
  displayNodes: GraphNode[]
  displayEdges: GraphEdge[]
  communities: CommunityInfo[]
  t: TFunction
  setNodes: Dispatch<SetStateAction<GraphNode[]>>
  setEdges: Dispatch<SetStateAction<GraphEdge[]>>
  setSurprisingConns: Dispatch<SetStateAction<SurprisingConnection[]>>
  setKnowledgeGaps: Dispatch<SetStateAction<KnowledgeGap[]>>
}

/** 管理 JSON Canvas 1.0 (.canvas) 导出、读取预览与合并入视图 */
export function useGraphCanvasInterop(params: UseGraphCanvasInteropParams) {
  const {
    project, nodes, edges, displayNodes, displayEdges, communities, t,
    setNodes, setEdges, setSurprisingConns, setKnowledgeGaps,
  } = params
  const [canvasImportOpen, setCanvasImportOpen] = useState(false)
  const [canvasImportText, setCanvasImportText] = useState("")
  const [canvasImportError, setCanvasImportError] = useState<string | null>(null)
  const [canvasImportPreview, setCanvasImportPreview] = useState<JsonCanvasImportPreview | null>(null)

  const handleParseCanvasPreview = useCallback((raw: string) => {
    const parsed = parseJsonCanvas(raw)
    if (!parsed.ok) {
      setCanvasImportError(parsed.errors.join("；"))
      setCanvasImportPreview(null)
      return
    }
    setCanvasImportError(null)
    setCanvasImportPreview(previewJsonCanvasImport(nodes, edges, parsed.canvas))
  }, [nodes, edges])

  const handleExportCanvas = useCallback(async () => {
    if (!project) return
    const serialized = serializeJsonCanvas(
      graphToJsonCanvas(displayNodes, displayEdges, { communities, projectPath: normalizePath(project.path) }),
    )
    const defaultPath = `${normalizePath(project.path)}/knowledge-graph.canvas`
    let targetPath: string | null = null
    try {
      targetPath = await pickSave({ defaultPath, filters: [{ name: "JSON Canvas", extensions: ["canvas", "json"] }] })
    } catch (err) {
      logger.warn("graph-view-controller", "pickSave failed for canvas export, using default path", {
        defaultPath,
        error: toErrorMessage(err),
      })
      targetPath = defaultPath
    }
    if (!targetPath) return
    try {
      await writeFileAtomic(targetPath, serialized)
      toast.success(t("graph.exportCanvasSuccess", { path: targetPath, defaultValue: `已导出 .canvas：${targetPath}` }))
    } catch (err) {
      toast.error(formatOperationError(t, err))
    }
  }, [project, displayNodes, displayEdges, communities, t])

  const handlePickCanvasFile = useCallback(async () => {
    try {
      const picked = await pickOpen({ filters: [{ name: "JSON Canvas", extensions: ["canvas", "json"] }] })
      if (!picked) return
      const raw = await readFile(picked)
      setCanvasImportText(raw)
      handleParseCanvasPreview(raw)
    } catch (err) {
      setCanvasImportError(toErrorMessage(err))
    }
  }, [handleParseCanvasPreview])

  const handleConfirmCanvasMerge = useCallback(() => {
    if (!canvasImportPreview) return
    setNodes(canvasImportPreview.mergedNodes)
    setEdges(canvasImportPreview.mergedEdges)
    setSurprisingConns(findSurprisingConnections(canvasImportPreview.mergedNodes, canvasImportPreview.mergedEdges, communities))
    setKnowledgeGaps(detectKnowledgeGaps(canvasImportPreview.mergedNodes, canvasImportPreview.mergedEdges, communities))
    toast.success(t("graph.importCanvasMerged", { defaultValue: "已合并 .canvas 预览到当前图谱视图" }))
    setCanvasImportOpen(false)
    setCanvasImportPreview(null)
    setCanvasImportError(null)
    setCanvasImportText("")
  }, [canvasImportPreview, communities, setEdges, setKnowledgeGaps, setNodes, setSurprisingConns, t])

  return {
    canvasImportOpen, setCanvasImportOpen,
    canvasImportText, setCanvasImportText,
    canvasImportError, setCanvasImportError,
    canvasImportPreview, setCanvasImportPreview,
    handleParseCanvasPreview, handleExportCanvas, handlePickCanvasFile, handleConfirmCanvasMerge,
  }
}
