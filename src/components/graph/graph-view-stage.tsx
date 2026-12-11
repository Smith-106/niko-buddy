import { useEffect, useState, type Dispatch, type SetStateAction } from "react"
import { SigmaContainer, useSetSettings } from "@react-sigma/core"
import type { Settings } from "sigma/settings"
import { Crosshair, Download, FileText, Network, Pause, Play, Upload } from "lucide-react"
import { useTranslation } from "react-i18next"
import { ErrorBoundary } from "@/components/error-boundary"
import { Button } from "@/components/ui/button"
import { requestConfirm } from "@/lib/confirm-dialog"
import { toast } from "@/lib/toast"
import { normalizePath } from "@/lib/path-utils"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import type { JsonCanvasImportPreview } from "@/lib/novel/export-kit"
import type { GraphLayoutPresetKey } from "@/lib/graph-layout"
import type { GraphMode } from "@/lib/graph-mode"
import { getSigmaThemeColors, type GraphEdgeStyle, type GraphLabelDisplayMode, type SigmaThemeColors } from "@/lib/graph-style"
import type { GraphVisualTier } from "@/lib/graph-layout"
import type { GraphDisplayMode } from "./graph-view-derived"
import { DocumentGraphView } from "./document-graph-view"
import { MindMapGraphView, ZoomControls } from "./mindmap-views"
import {
  CameraFocusController,
  EventHandler,
  GraphLoader,
  HighlightManager,
  SigmaCameraResetTrigger,
  SigmaResizeRefresher,
  type ColorMode,
} from "./sigma-graph-views"
import { NodeInspectorDrawer } from "./node-inspector-drawer"
import { GraphNodeSearch } from "./graph-node-search"
import { GraphLegend } from "./graph-legend"
import { GraphCommunityBubblesOverlay } from "./graph-community-bubbles-overlay"
import { GraphLassoOverlay } from "./graph-lasso-overlay"
import { GraphHoverCardLive, type GraphHoverChannel } from "./graph-hover-card"
import type { PageRankResult } from "@/lib/graph-algorithms"
import { BatchExtractScopeDialog } from "@/components/layout/knowledge-tree"

async function openProjectFromGraph() {
  const { pickDirectory } = await import("@/lib/platform")
  const { openProject } = await import("@/commands/fs")
  const path = await pickDirectory()
  if (!path) return
  try {
    const proj = await openProject(path)
    const { claimProjectOwnership } = await import("@/lib/project-owner")
    const claim = await claimProjectOwnership(proj.path)
    if (!claim.ok && claim.conflict && claim.occupant) {
      const started = new Date(claim.occupant.startedAt).toLocaleTimeString()
      const proceed = await requestConfirm(`该项目正被「${claim.occupant.app}」占用（${started} 起）。\n两个引擎实例同时写入 .niko-buddy/ 与 .novel/status.json 会互相覆盖。\n\n确定继续打开？`)
      if (!proceed) return
    }
    const { hydrateProjectOnOpen } = await import("@/lib/composition-root")
    await hydrateProjectOnOpen(proj)
  } catch (err) {
    toast.error(`打开项目失败：${err}`)
  }
}

export interface GraphEmptyStateViewProps {
  hasProject: boolean
  loading: boolean
  error: string | null
  nodeCount: number
  novelMode: boolean
  onRetry: () => void
  onGoToSources: () => void
}

/** 渲染图谱无项目、加载骨架、异常与空节点四类早退状态 */
export function GraphEmptyStateView(props: GraphEmptyStateViewProps) {
  const { t } = useTranslation()
  if (!props.hasProject) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
        <h1 className="sr-only">{t("novel.graph.title")}</h1>
        <Network className="h-10 w-10 opacity-30" aria-hidden="true" />
        <p className="text-sm">{t("graph.openProject")}</p>
        <Button variant="outline" size="sm" onClick={() => void openProjectFromGraph()}>打开项目</Button>
      </div>
    )
  }
  if (props.loading) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 text-muted-foreground" data-testid="graph-loading-skeleton" aria-busy="true" aria-label={t("graph.buildingGraph")}>
        <h1 className="sr-only">{t("novel.graph.title")}</h1>
        <div className="relative h-40 w-64" aria-hidden="true">
          <div className="absolute left-6 top-16 h-px w-14 rotate-12 animate-pulse bg-muted" />
          <div className="absolute left-24 top-10 h-px w-16 -rotate-12 animate-pulse bg-muted" />
          <div className="absolute left-24 top-24 h-px w-14 rotate-6 animate-pulse bg-muted" />
          <div className="absolute left-4 top-20 h-5 w-5 animate-pulse rounded-full bg-muted" />
          <div className="absolute left-40 top-14 h-6 w-6 animate-pulse rounded-full bg-muted" />
        </div>
        <p className="text-sm">{t("graph.buildingGraph")}</p>
      </div>
    )
  }
  if (props.error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
        <h1 className="sr-only">{t("novel.graph.title")}</h1>
        <Network className="h-10 w-10 opacity-30" aria-hidden="true" />
        <p className="text-sm text-destructive">{props.error}</p>
        <Button variant="outline" size="sm" onClick={props.onRetry}>{t("graph.retry")}</Button>
      </div>
    )
  }
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
      <h1 className="sr-only">{t("novel.graph.title")}</h1>
      <Network className="h-10 w-10 opacity-30" aria-hidden="true" />
      <p className="text-sm">{t("graph.noPages")}</p>
      <p className="text-xs">{t(props.novelMode ? "novel.graph.importSourcesHint" : "graph.importSourcesHint")}</p>
      <Button variant="outline" size="sm" onClick={props.onGoToSources}>去导入资料</Button>
    </div>
  )
}

export interface GraphCanvasInteropBarProps {
  readonly importOpen: boolean
  readonly importText: string
  readonly importError: string | null
  readonly importPreview: JsonCanvasImportPreview | null
  readonly onExportCanvas: () => void
  readonly onToggleImport: () => void
  readonly onChangeImportText: (raw: string) => void
  readonly onPickImportFile: () => void
  readonly onParsePreview: (raw: string) => void
  readonly onConfirmMerge: () => void
  readonly onCancelImport: () => void
}

export function GraphCanvasInteropBar({
  importOpen, importText, importError, importPreview, onExportCanvas, onToggleImport,
  onChangeImportText, onPickImportFile, onParsePreview, onConfirmMerge, onCancelImport,
}: GraphCanvasInteropBarProps) {
  const { t } = useTranslation()
  return (
    <div data-testid="graph-canvas-toolbar" className="shrink-0 border-b bg-background/95 px-3 py-1.5 text-xs">
      <h1 className="sr-only">{t("novel.graph.title")}</h1>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-muted-foreground">{t("graph.jsonCanvasBadge", { defaultValue: "JSON Canvas 1.0 (.canvas)" })}</span>
        <div className="flex items-center gap-1.5">
          <Button type="button" variant="outline" size="sm" data-testid="graph-export-canvas-btn" className="h-7 gap-1 px-2 text-xs" onClick={onExportCanvas}>
            <Download className="h-3 w-3" />{t("graph.exportCanvas", { defaultValue: "导出 .canvas" })}
          </Button>
          <Button type="button" variant={importOpen ? "secondary" : "outline"} size="sm" data-testid="graph-import-canvas-btn" className="h-7 gap-1 px-2 text-xs" onClick={onToggleImport}>
            <Upload className="h-3 w-3" />{t("graph.importCanvas", { defaultValue: "导入 .canvas" })}
          </Button>
        </div>
      </div>
      {importOpen && (
        <div data-testid="graph-canvas-import-panel" className="mt-2 space-y-2 rounded-md border bg-muted/20 p-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" data-testid="graph-import-canvas-pick-btn" className="h-7 text-xs" onClick={onPickImportFile}>
              {t("graph.pickCanvasFile", { defaultValue: "选择 .canvas 文件" })}
            </Button>
            <input type="file" accept=".canvas,.json" data-testid="graph-import-canvas-file" className="text-xs text-muted-foreground" onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void file.text().then((c) => { onChangeImportText(c); onParsePreview(c) })
            }} />
          </div>
          <textarea data-testid="graph-import-canvas-textarea" value={importText} onChange={(e) => onChangeImportText(e.target.value)} placeholder={t("graph.pasteCanvasPlaceholder", { defaultValue: "或直接粘贴 JSON Canvas 1.0 内容进行校验预览…" })} rows={3} className="w-full rounded border bg-background p-2 font-mono text-xs" />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" data-testid="graph-import-canvas-parse-btn" className="h-7 text-xs" onClick={() => onParsePreview(importText)}>{t("graph.previewCanvasImport", { defaultValue: "解析预览" })}</Button>
            <Button type="button" size="sm" variant="ghost" data-testid="graph-canvas-cancel-import" className="h-7 text-xs" onClick={onCancelImport}>{t("graph.cancel")}</Button>
          </div>
          {importError && <p data-testid="graph-canvas-import-error" role="alert" className="text-xs text-destructive">{importError}</p>}
          {importPreview && (
            <div data-testid="graph-canvas-import-preview" className="flex flex-wrap items-center justify-between gap-2 rounded border border-primary/30 bg-primary/5 px-2.5 py-1.5">
              <span>{t("graph.canvasImportSummary", { addedNodes: importPreview.addedNodes.length, updatedNodes: importPreview.updatedNodes.length, addedEdges: importPreview.addedEdges.length, groups: importPreview.groups.length, defaultValue: `新增节点 +${importPreview.addedNodes.length} · 更新节点 ~${importPreview.updatedNodes.length} · 新增连线 +${importPreview.addedEdges.length} · 分组 ${importPreview.groups.length}` })}</span>
              <Button type="button" size="sm" data-testid="graph-canvas-confirm-merge" className="h-7 text-xs" onClick={onConfirmMerge}>{t("graph.confirmCanvasMerge", { defaultValue: "确认合并到视图" })}</Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export interface GraphFocusStatusBarProps {
  focusActive: boolean
  focusNode: GraphNode | null
  hasNeighborhood: boolean
  displayNodeCount: number
  timelineNodeCount: number
  focusDepth: 1 | 2
  onEnableFocus: () => void
  onSelectDepth: (d: 1 | 2) => void
  onShowFullGraph: () => void
}

export function GraphFocusStatusBar(props: GraphFocusStatusBarProps) {
  const { t } = useTranslation()
  return (
    <div className="absolute top-3 left-1/2 z-20 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-full border bg-background/95 py-1 pl-3 pr-1.5 text-xs elevation-3 backdrop-blur-sm">
      <Crosshair className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      {!props.focusActive ? (
        <button type="button" className="inline-flex min-h-6 items-center rounded-full px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground" onClick={props.onEnableFocus}>
          {t("graph.enableFocus", { defaultValue: "聚焦模式" })}
        </button>
      ) : props.hasNeighborhood && props.focusNode ? (
        <>
          <span className="max-w-40 truncate font-medium text-foreground" title={`${props.focusNode.label} · ${t("graph.focusHint", { defaultValue: "点击任意节点切换焦点" })}`}>
            {t("graph.focus", { defaultValue: "焦点" })}：{props.focusNode.label}
          </span>
          <span className="shrink-0 text-muted-foreground">{props.displayNodeCount}/{props.timelineNodeCount}</span>
          <div className="flex shrink-0 items-center gap-0.5 rounded-full bg-muted p-0.5">
            {([1, 2] as const).map((d) => (
              <button
                key={d}
                type="button"
                data-testid={`graph-focus-depth-${d}`}
                className={`inline-flex min-h-6 items-center rounded-full px-2 py-0.5 ${props.focusDepth === d ? "bg-background font-medium text-foreground elevation-1" : "text-muted-foreground hover:text-foreground"}`}
                onClick={() => props.onSelectDepth(d)}
                aria-label={d === 1 ? t("graph.oneHop", { defaultValue: "1跳" }) : t("graph.twoHops", { defaultValue: "2跳" })}
              >
                {d === 1 ? t("graph.oneHop", { defaultValue: "1跳" }) : t("graph.twoHops", { defaultValue: "2跳" })}
              </button>
            ))}
          </div>
          <button type="button" className="inline-flex min-h-6 items-center shrink-0 rounded-full px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground" onClick={props.onShowFullGraph}>
            {t("graph.showFullGraph", { defaultValue: "全图" })}
          </button>
        </>
      ) : null}
    </div>
  )
}

export interface GraphChapterTimelineBarProps {
  chapterRange: { min: number; max: number; current: number }
  maxChapter: number | null
  onChangeMaxChapter: (v: number | null) => void
}

export function GraphChapterTimelineBar({ chapterRange, maxChapter, onChangeMaxChapter }: GraphChapterTimelineBarProps) {
  const { t } = useTranslation()
  const [playing, setPlaying] = useState(false)
  const { min: minChapter, max: maxChapterBound, current: currentChapter } = chapterRange

  useEffect(() => {
    if (!playing) return
    if (minChapter >= maxChapterBound) {
      setPlaying(false)
      return
    }
    const timer = setTimeout(() => {
      const next = currentChapter + 1
      if (next >= maxChapterBound) {
        onChangeMaxChapter(null)
        setPlaying(false)
      } else {
        onChangeMaxChapter(next)
      }
    }, 900)
    return () => clearTimeout(timer)
  }, [playing, minChapter, currentChapter, maxChapterBound, onChangeMaxChapter])

  const handleTogglePlay = () => {
    if (minChapter >= maxChapterBound) return
    if (playing) {
      setPlaying(false)
      return
    }
    if (currentChapter >= maxChapterBound) {
      onChangeMaxChapter(minChapter)
    }
    setPlaying(true)
  }

  return (
    <div
      className="absolute bottom-3 right-3 z-20 flex max-w-[calc(100%-1.5rem)] items-center gap-2 rounded-full border border-border/80 bg-background/90 px-3 py-1 text-xs elevation-3 backdrop-blur-md sm:max-w-[calc(100%-17.5rem)]"
      data-testid="graph-chapter-timeline"
    >
      <button
        type="button"
        data-testid="graph-chapter-timeline-play"
        disabled={minChapter >= maxChapterBound}
        aria-pressed={playing}
        aria-label={playing ? t("graph.nmem.timelinePause") : t("graph.nmem.timelinePlay")}
        title={playing ? t("graph.nmem.timelinePause") : t("graph.nmem.timelinePlay")}
        onClick={handleTogglePlay}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/12 text-primary transition-colors hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-40"
      >
        {playing ? <Pause className="h-3 w-3" aria-hidden="true" /> : <Play className="h-3 w-3" aria-hidden="true" />}
      </button>
      <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0 tabular-nums text-muted-foreground">
        {t("graph.chapterUpTo", { current: chapterRange.current, max: chapterRange.max, defaultValue: `看到第 ${chapterRange.current} 章 / 共 ${chapterRange.max} 章` })}
      </span>
      <input
        type="range"
        min={chapterRange.min}
        max={chapterRange.max}
        step={1}
        value={chapterRange.current}
        aria-label={t("graph.chapterTimeline", { defaultValue: "章节时间轴" })}
        data-testid="graph-chapter-timeline-slider"
        className="h-6 w-36 cursor-pointer accent-primary"
        onChange={(e) => {
          setPlaying(false)
          const v = Number(e.target.value)
          onChangeMaxChapter(Number.isFinite(v) && v < chapterRange.max ? v : null)
        }}
      />
      {maxChapter !== null && (
        <button
          type="button"
          data-testid="graph-chapter-timeline-reset"
          className="inline-flex min-h-6 items-center shrink-0 rounded-full px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => {
            setPlaying(false)
            onChangeMaxChapter(null)
          }}
        >
          {t("graph.reset", { defaultValue: "重置" })}
        </button>
      )}
    </div>
  )
}

function SigmaThemeSync({ colorsRef, isDark }: { colorsRef: { current: SigmaThemeColors }; isDark: boolean }) {
  const setSettings = useSetSettings()
  useEffect(() => {
    const colors = getSigmaThemeColors(isDark)
    colorsRef.current = colors
    setSettings({ labelColor: { color: colors.label }, edgeLabelColor: { color: colors.edgeLabel } })
  }, [isDark, colorsRef, setSettings])
  return null
}

export interface GraphCanvasStageProps {
  displayMode: GraphDisplayMode
  filteredNodes: GraphNode[]
  filteredEdges: GraphEdge[]
  editingNode: GraphNode | null
  editingPath: string
  editingContent: string
  editStatus: string | null
  savingNode: boolean
  onEditNode: (node: GraphNode) => void
  onChangeEditingContent: Dispatch<SetStateAction<string>>
  onSaveNodeEdit: () => void
  onCancelNodeEdit: () => void
  graphMindMap: ReturnType<typeof import("@/lib/graph-readable").buildGraphMindMap>
  sigmaKey: number
  edgeStyle: GraphEdgeStyle
  sigmaSettings: Partial<Settings>
  themeColorsRef: { current: SigmaThemeColors }
  isDarkTheme: boolean
  displayNodes: GraphNode[]
  displayEdges: GraphEdge[]
  layoutPreset: GraphLayoutPresetKey
  colorMode: ColorMode
  novelMode: boolean
  graphMode: GraphMode
  labelDisplayMode: GraphLabelDisplayMode
  edgeColorHex: string
  edgeStrengthPercent: number
  edgeLabelsAlwaysVisible: boolean
  visualSettings: GraphVisualTier
  foreshadowingStatusMap: Map<string, string>
  onLayoutSettled: () => void
  onNodeClick: (nodeId: string) => void
  onNodeDoubleClick: (nodeId: string) => void
  onNodeContextMenu: (nodeId: string, x: number, y: number) => void
  onStageClick: () => void
  highlightedNodes: Set<string>
  inspectorNodeId: string | null
  cameraFocus: { nodeId: string; nonce: number } | null
  layoutSignal: number
  inspectorNode: GraphNode | null
  nodes: GraphNode[]
  edges: GraphEdge[]
  onInspectorSelectNode: (nodeId: string) => void
  timelineNodes: GraphNode[]
  onOpenNodeFileAndSwitchWiki: (node: GraphNode) => void
  onCloseInspector: () => void
  nodeTypeLabels: Record<string, string>
  displayNodeIdSet: Set<string>
  searchVisible: boolean
  onSearchSelectNode: (nodeId: string) => void
  batchScope: { chapter: number | null } | null
  projectPath: string
  onCloseBatchScope: () => void
  typeCounts: Record<string, number>
  communities: CommunityInfo[]
  hiddenTypes: ReadonlySet<string>
  orphanHighlight: boolean
  orphanNodeIds: string[]
  legendCollapsed: boolean
  onToggleLegendCollapsed: () => void
  onShowAllTypes: () => void
  onToggleOrphan: () => void
  onToggleType: (type: string) => void
  onSelectCommunity: (memberIds: string[], isActive: boolean, communityId?: number) => void
  /** nmem 升级扩展 Props（可选，保证向后兼容） */
  useTopWorkbenchChrome?: boolean
  showBubbles?: boolean
  activeCommunityId?: number | null
  lassoActive?: boolean
  recenterSignal?: number
  pageRankScores?: ReadonlyMap<string, number>
  pageRankResult?: PageRankResult | null
  scaleByPageRank?: boolean
  pathEdgeKeys?: ReadonlySet<string>
  hoverChannel?: GraphHoverChannel
  hoverSuppressed?: boolean
  focusActive?: boolean
  hopsMap?: ReadonlyMap<string, number>
  onNodeCtrlClick?: (nodeId: string) => void
  onNodeHover?: (nodeId: string | null) => void
  onLassoSelectNodes?: (nodeIds: string[]) => void
}

function SigmaStageCanvas({ props }: { props: GraphCanvasStageProps }) {
  return (
    <ErrorBoundary>
      <SigmaContainer
        key={`${props.sigmaKey}-${props.edgeStyle}`}
        style={{ width: "100%", height: "100%", background: "transparent" }}
        settings={props.sigmaSettings}
      >
        <SigmaThemeSync colorsRef={props.themeColorsRef} isDark={props.isDarkTheme} />
        <GraphLoader
          nodes={props.displayNodes}
          edges={props.displayEdges}
          layoutPreset={props.layoutPreset}
          colorMode={props.colorMode}
          novelMode={props.novelMode}
          graphMode={props.graphMode}
          labelDisplayMode={props.labelDisplayMode}
          edgeColorHex={props.edgeColorHex}
          edgeStrengthPercent={props.edgeStrengthPercent}
          edgeLabelsAlwaysVisible={props.edgeLabelsAlwaysVisible}
          visualSettings={props.visualSettings}
          foreshadowingStatusMap={props.foreshadowingStatusMap}
          pageRankScores={props.pageRankScores}
          scaleByPageRank={props.scaleByPageRank}
          onLayoutSettled={props.onLayoutSettled}
        />
        <EventHandler
          onNodeClick={props.onNodeClick}
          onNodeCtrlClick={props.onNodeCtrlClick}
          onNodeDoubleClick={props.onNodeDoubleClick}
          onNodeContextMenu={props.onNodeContextMenu}
          onNodeHover={props.onNodeHover}
          onStageClick={props.onStageClick}
          highlightedNodes={props.highlightedNodes}
          selectedNodeId={props.inspectorNodeId}
          pathEdgeKeys={props.pathEdgeKeys}
        />
        <HighlightManager
          highlightedNodes={props.highlightedNodes}
          selectedNodeId={props.inspectorNodeId}
          pathEdgeKeys={props.pathEdgeKeys}
        />
        <CameraFocusController
          targetNodeId={props.cameraFocus?.nodeId ?? null}
          nonce={props.cameraFocus?.nonce ?? 0}
          layoutSignal={props.layoutSignal}
        />
        <SigmaCameraResetTrigger signal={props.recenterSignal ?? 0} />
        <GraphCommunityBubblesOverlay
          enabled={Boolean(props.showBubbles)}
          communities={props.communities}
          isDarkTheme={props.isDarkTheme}
          activeCommunityId={props.activeCommunityId ?? null}
        />
        <GraphLassoOverlay
          active={Boolean(props.lassoActive)}
          onSelectNodes={props.onLassoSelectNodes ?? (() => undefined)}
        />
        <SigmaResizeRefresher />
        <ZoomControls />
      </SigmaContainer>
    </ErrorBoundary>
  )
}

/** 渲染核心图谱画布（Sigma/文档/导图模式）、详情抽屉、搜索框、批量提取与图例 */
export function GraphCanvasStage(props: GraphCanvasStageProps) {
  return (
    <>
      {props.displayMode === "document" ? (
        <DocumentGraphView
          nodes={props.filteredNodes}
          edges={props.filteredEdges}
          editingNode={props.editingNode}
          editingPath={props.editingPath}
          editingContent={props.editingContent}
          editStatus={props.editStatus}
          savingNode={props.savingNode}
          onEditNode={props.onEditNode}
          onChangeEditingContent={props.onChangeEditingContent}
          onSaveNodeEdit={props.onSaveNodeEdit}
          onCancelNodeEdit={props.onCancelNodeEdit}
        />
      ) : props.displayMode === "mindmap" ? (
        <MindMapGraphView mindMap={props.graphMindMap} />
      ) : (
        <SigmaStageCanvas props={props} />
      )}

      {!props.useTopWorkbenchChrome && props.displayMode === "graph" && props.inspectorNode && (
        <NodeInspectorDrawer
          node={props.inspectorNode}
          nodes={props.nodes}
          edges={props.edges}
          isDarkTheme={props.isDarkTheme}
          onSelectNode={props.onInspectorSelectNode}
          onOpenWiki={(path) => {
            // 章节时间轴防剧透契约：仅允许打开当前时间轴可见节点的 Wiki 档案
            const target = props.timelineNodes.find((n) => n.path === path)
            if (target) props.onOpenNodeFileAndSwitchWiki(target)
          }}
          onClose={props.onCloseInspector}
          nodeTypeLabels={props.nodeTypeLabels}
          visibleNodeIds={props.displayNodeIdSet}
        />
      )}

      {props.displayMode === "graph" && props.hoverChannel && (
        <GraphHoverCardLive
          channel={props.hoverChannel}
          suppressed={Boolean(props.hoverSuppressed)}
          isDarkTheme={props.isDarkTheme}
          displayNodes={props.displayNodes}
          allEdges={props.edges}
          nodeTypeLabels={props.nodeTypeLabels}
          communities={props.communities}
          pageRankResult={props.pageRankResult ?? null}
          focusActive={Boolean(props.focusActive)}
          hopsMap={props.hopsMap ?? new Map()}
        />
      )}

      {!props.useTopWorkbenchChrome && props.searchVisible && (
        <div className="absolute top-3 left-3 z-20">
          <GraphNodeSearch nodes={props.timelineNodes} onSelectNode={props.onSearchSelectNode} />
        </div>
      )}

      {props.batchScope && (
        <BatchExtractScopeDialog
          open
          projectPath={normalizePath(props.projectPath)}
          seedChapter={props.batchScope.chapter}
          onClose={props.onCloseBatchScope}
        />
      )}

      <GraphLegend
        colorMode={props.colorMode}
        displayMode={props.displayMode}
        novelMode={props.novelMode}
        nodeTypeLabels={props.nodeTypeLabels}
        typeCounts={props.typeCounts}
        communities={props.communities}
        displayNodes={props.displayNodes}
        highlightedNodes={props.highlightedNodes}
        hiddenTypes={props.hiddenTypes}
        orphanHighlight={props.orphanHighlight}
        orphanNodeIds={props.orphanNodeIds}
        legendCollapsed={props.legendCollapsed}
        onToggleCollapsed={props.onToggleLegendCollapsed}
        onShowAllTypes={props.onShowAllTypes}
        onToggleOrphan={props.onToggleOrphan}
        onToggleType={props.onToggleType}
        onSelectCommunity={props.onSelectCommunity}
      />
    </>
  )
}
