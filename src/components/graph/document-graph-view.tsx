import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { Pagination, PAGINATION_PAGE_SIZE } from "@/components/ui/pagination"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { useWikiStore } from "@/stores/wiki-store"
import { writeFileAtomic } from "@/commands/fs"
import { type GraphEdge, type GraphNode } from "@/lib/wiki-graph"
import { normalizePath } from "@/lib/path-utils"
import {
  buildGraphRiskReport,
  buildGraphRiskSummaryItemsForGroup,
  filterGraphDocumentNodes,
  filterGraphDocumentNodesByIsolation,
  filterGraphDocumentNodesByRelations,
  filterGraphDocumentNodesByRiskState,
  filterGraphDocumentNodesBySearch,
  filterNonZeroRiskSummaryItems,
  getGraphDocumentIsolationStats,
  getGraphDocumentNodeTypeOptions,
  getGraphDocumentQuickRiskFilters,
  getGraphDocumentRiskStateOptions,
  getGraphDocumentSortOptions,
  getGraphNodeRiskStateLabel,
  getGraphRiskSummaryTotal,
  getNextGraphNodeRiskStateLabel,
  groupGraphDocumentNodes,
  setGraphNodeRiskStateInContent,
  sortGraphDocumentNodes,
} from "@/lib/graph-readable"
import { formatOperationError } from "@/lib/format-operation-error"
import { preferredScrollBehavior } from "@/hooks/use-prefers-reduced-motion"
import {
  DocumentGraphFilterToolbar,
  DocumentGraphNodeCard,
  DocumentGraphRiskSummaryCard,
  graphDocumentNodeDomId,
  type DocumentGraphLabels,
  type DocumentGraphSortMode,
  type RiskStateHistoryEntry,
} from "./document-graph-sections"

function graphNodeLabel(nodes: GraphNode[], id: string): string {
  return nodes.find((node) => node.id === id)?.label ?? id
}

function isDangerRiskStateLabel(label: string | null | undefined): boolean {
  return label === "疑似冲突" || label === "疑似矛盾"
}

function buildDocumentGraphLabels(t: TFunction): DocumentGraphLabels {
  return {
    riskStatsTitle: "当前分类风险统计",
    formatRiskPendingTotal: (count) => `（共 ${count} 项待处理）`,
    clearFilterBtn: "清除筛选",
    exportReportBtn: "导出报告",
    nodeTypeLabel: "节点类型",
    stateLabel: "状态",
    sortByLabel: "排序方式",
    hideUnrelatedLabel: "隐藏无关系节点",
    formatVisibleCount: (visible, total) => `当前显示 ${visible} / ${total} 个节点`,
    formatIsolatedCount: (count) => `孤立节点 ${count} 个`,
    expandAllBtn: "全部展开",
    collapseAllBtn: "全部收起",
    onlyIsolatedBtn: "只看孤立节点",
    emptyIsolatedHint: "当前分类暂无孤立节点。",
    emptyFilteredHint: "当前筛选下暂无节点。",
    adjustFilterHint: "可调整上方的筛选条件。",
    collapseBtn: t("chat.collapse", { defaultValue: "收起" }),
    expandBtn: t("chat.expand", { defaultValue: "展开" }),
    nodeTypePrefix: "节点类型：",
    linkCountPrefix: "关联数量：",
    sourcePathPrefix: "来源路径：",
    noneFallback: "暂无",
    relationColumn: "关系",
    directionOutgoing: "指向对方",
    directionIncoming: "来自对方",
    colon: "：",
  }
}

/** 管理文档图谱的分组、筛选、排序、分页与跨页编辑跳转状态。 */
function useDocumentGraphState(nodes: GraphNode[], edges: GraphEdge[], editingNode: GraphNode | null) {
  const groups = useMemo(() => groupGraphDocumentNodes(nodes), [nodes])
  const [activeGroupTitle, setActiveGroupTitle] = useState(groups[0]?.title ?? "")
  const [selectedNodeType, setSelectedNodeType] = useState("all")
  const [selectedRiskState, setSelectedRiskState] = useState("all")
  const [activeQuickRiskFilterKey, setActiveQuickRiskFilterKey] = useState("")
  const [documentSortMode, setDocumentSortMode] = useState<DocumentGraphSortMode>("default")
  const [documentSearchQuery, setDocumentSearchQuery] = useState("")
  const [hideUnrelatedNodes, setHideUnrelatedNodes] = useState(false)
  const [showOnlyIsolatedNodes, setShowOnlyIsolatedNodes] = useState(false)
  const [riskStateOverrides, setRiskStateOverrides] = useState<Record<string, string>>({})
  const [riskStateHistory, setRiskStateHistory] = useState<RiskStateHistoryEntry[]>([])
  const [expandedNodeIds, setExpandedNodeIds] = useState<Set<string>>(new Set())
  const [documentNodePage, setDocumentNodePage] = useState(0)
  const [pendingScrollNodeId, setPendingScrollNodeId] = useState<string | null>(null)

  const activeGroup = groups.find((group) => group.title === activeGroupTitle) ?? groups[0]
  const activeGroupNodes = useMemo(() => activeGroup?.nodes ?? [], [activeGroup])
  const nodeTypeOptions = useMemo(() => getGraphDocumentNodeTypeOptions(activeGroupNodes), [activeGroupNodes])
  const riskStateOptions = useMemo(() => getGraphDocumentRiskStateOptions(activeGroupNodes, riskStateOverrides), [activeGroupNodes, riskStateOverrides])
  const visibleNodes = useMemo(() => {
    const byType = filterGraphDocumentNodes(activeGroupNodes, selectedNodeType)
    const byRiskState = filterGraphDocumentNodesByRiskState(byType, riskStateOverrides, selectedRiskState)
    const bySearch = filterGraphDocumentNodesBySearch(byRiskState, documentSearchQuery)
    const byRelations = filterGraphDocumentNodesByRelations(bySearch, edges, hideUnrelatedNodes)
    const byIsolation = filterGraphDocumentNodesByIsolation(byRelations, edges, showOnlyIsolatedNodes)
    return sortGraphDocumentNodes(byIsolation, documentSortMode)
  }, [activeGroupNodes, documentSearchQuery, documentSortMode, edges, hideUnrelatedNodes, riskStateOverrides, selectedNodeType, selectedRiskState, showOnlyIsolatedNodes])
  const documentNodePageCount = Math.max(1, Math.ceil(visibleNodes.length / PAGINATION_PAGE_SIZE))

  useEffect(() => {
    if (groups.length === 0) return
    if (!groups.some((group) => group.title === activeGroupTitle)) {
      setActiveGroupTitle(groups[0].title)
    }
  }, [activeGroupTitle, groups])
  useEffect(() => {
    if (!nodeTypeOptions.some((option) => option.value === selectedNodeType)) setSelectedNodeType("all")
  }, [nodeTypeOptions, selectedNodeType])
  useEffect(() => {
    if (!riskStateOptions.some((option) => option.value === selectedRiskState)) setSelectedRiskState("all")
  }, [riskStateOptions, selectedRiskState])
  useEffect(() => {
    setDocumentNodePage(0)
  }, [activeGroupTitle, selectedNodeType, selectedRiskState, documentSearchQuery, hideUnrelatedNodes, showOnlyIsolatedNodes])
  useEffect(() => {
    if (documentNodePage > documentNodePageCount - 1) setDocumentNodePage(0)
  }, [documentNodePage, documentNodePageCount])

  const groupsRef = useRef(groups)
  groupsRef.current = groups
  const activeGroupTitleRef = useRef(activeGroupTitle)
  activeGroupTitleRef.current = activeGroupTitle
  useEffect(() => {
    if (!editingNode) return
    setExpandedNodeIds((current) => new Set(current).add(editingNode.id))
    const ownerGroup = groupsRef.current.find((group) => group.nodes.some((node) => node.id === editingNode.id))
    if (ownerGroup && ownerGroup.title !== activeGroupTitleRef.current) setActiveGroupTitle(ownerGroup.title)
    setPendingScrollNodeId(editingNode.id)
  }, [editingNode])

  useEffect(() => {
    if (!pendingScrollNodeId) return
    const idx = visibleNodes.findIndex((node) => node.id === pendingScrollNodeId)
    if (idx < 0) return
    const targetPage = Math.floor(idx / PAGINATION_PAGE_SIZE)
    if (targetPage !== documentNodePage) {
      setDocumentNodePage(targetPage)
      return
    }
    const el = document.getElementById(graphDocumentNodeDomId(pendingScrollNodeId))
    /* v8 ignore next -- 台账 document-graph-view.tsx L145：visibleDocumentNodes 是同一 visibleNodes 的等页切片，React 提交 DOM 后元素必存在 */
    if (!el) return
    el.scrollIntoView({ block: "start", behavior: preferredScrollBehavior() })
    setPendingScrollNodeId(null)
  }, [pendingScrollNodeId, documentNodePage, visibleNodes])

  return {
    groups, activeGroup, activeGroupNodes, nodeTypeOptions, riskStateOptions, visibleNodes,
    documentNodePageCount, selectedNodeType, setSelectedNodeType, selectedRiskState, setSelectedRiskState,
    activeQuickRiskFilterKey, setActiveQuickRiskFilterKey, documentSortMode, setDocumentSortMode,
    documentSearchQuery, setDocumentSearchQuery, hideUnrelatedNodes, setHideUnrelatedNodes,
    showOnlyIsolatedNodes, setShowOnlyIsolatedNodes, riskStateOverrides, setRiskStateOverrides,
    riskStateHistory, setRiskStateHistory, expandedNodeIds, setExpandedNodeIds,
    documentNodePage, setDocumentNodePage, setActiveGroupTitle,
  }
}

interface DocumentGraphViewProps {
  nodes: GraphNode[]
  edges: GraphEdge[]
  editingNode: GraphNode | null
  editingPath: string
  editingContent: string
  editStatus: string | null
  savingNode: boolean
  onEditNode: (node: GraphNode) => void
  onChangeEditingContent: (content: string) => void
  onSaveNodeEdit: () => void
  onCancelNodeEdit: () => void
}

/** 将当前图谱风险摘要导出到项目 `wiki/risk-report.md`。 */
async function exportGraphRiskReport(
  nodes: GraphNode[],
  riskStateOverrides: Record<string, string>,
  t: TFunction,
  setRiskReportStatus: (status: { kind: "ok" | "error"; text: string }) => void,
) {
  const projectPath = useWikiStore.getState().project?.path
  if (!projectPath) return
  const reportPath = normalizePath(`${projectPath}/wiki/risk-report.md`)
  try {
    await writeFileAtomic(reportPath, buildGraphRiskReport(nodes, riskStateOverrides))
    setRiskReportStatus({ kind: "ok", text: `风险报告已导出：${reportPath}` })
  } catch (err) {
    setRiskReportStatus({ kind: "error", text: formatOperationError(t, err) })
  }
}

function DocumentGraphActiveGroupSection({
  activeGroupTitle,
  activeGroupIndex,
  visibleNodeTotal,
  visibleDocumentNodes,
  documentNodePage,
  documentNodePageCount,
  showOnlyIsolatedNodes,
  nodes,
  edges,
  riskStateOverrides,
  riskStateHistory,
  expandedNodeIds,
  editingNode,
  editingPath,
  editingContent,
  editStatus,
  savingNode,
  labels,
  t,
  onToggleNode,
  onCycleRiskState,
  onEditNode,
  onChangeEditingContent,
  onSaveNodeEdit,
  onCancelNodeEdit,
  onPrevPage,
  onNextPage,
}: {
  activeGroupTitle: string
  activeGroupIndex: number
  visibleNodeTotal: number
  visibleDocumentNodes: GraphNode[]
  documentNodePage: number
  documentNodePageCount: number
  showOnlyIsolatedNodes: boolean
  nodes: GraphNode[]
  edges: GraphEdge[]
  riskStateOverrides: Record<string, string>
  riskStateHistory: RiskStateHistoryEntry[]
  expandedNodeIds: Set<string>
  editingNode: GraphNode | null
  editingPath: string
  editingContent: string
  editStatus: string | null
  savingNode: boolean
  labels: DocumentGraphLabels
  t: TFunction
  onToggleNode: (nodeId: string) => void
  onCycleRiskState: (node: GraphNode) => void
  onEditNode: (node: GraphNode) => void
  onChangeEditingContent: (content: string) => void
  onSaveNodeEdit: () => void
  onCancelNodeEdit: () => void
  onPrevPage: () => void
  onNextPage: () => void
}) {
  return (
    <section className="editorial-paper-sheet p-5">
      <h2 className="mb-4 border-b border-border/65 pb-3 text-lg font-semibold text-foreground">
        {activeGroupIndex + 1}. {activeGroupTitle}
      </h2>
      {visibleNodeTotal === 0 ? (
        <EditorialEmptyState
          surface="plain"
          className="min-h-[12rem] p-4 sm:p-6"
          title={showOnlyIsolatedNodes ? labels.emptyIsolatedHint : labels.emptyFilteredHint}
          description={labels.adjustFilterHint}
        />
      ) : (
        <div
          className={
            editingNode
              ? "space-y-3 [&>article]:rounded-xl [&>article]:border-transparent [&>article]:bg-secondary/35"
              : "grid grid-cols-1 items-start gap-3 xl:grid-cols-2 [&>article]:rounded-xl [&>article]:border-transparent [&>article]:bg-secondary/35"
          }
        >
          {visibleDocumentNodes.map((node, nodeIndex) => {
            const riskStateLabel = riskStateOverrides[node.id] ?? getGraphNodeRiskStateLabel(node.type)
            const isEditing = editingNode?.id === node.id
            return (
              <DocumentGraphNodeCard
                key={node.id}
                node={node}
                headingPrefix={`${activeGroupIndex + 1}.${documentNodePage * PAGINATION_PAGE_SIZE + nodeIndex + 1}`}
                nodes={nodes}
                edges={edges}
                riskStateOverride={riskStateOverrides[node.id]}
                nodeHistory={riskStateHistory.filter((h) => h.nodeId === node.id)}
                isExpanded={expandedNodeIds.has(node.id) || isEditing}
                isEditing={isEditing}
                isDangerNode={isDangerRiskStateLabel(riskStateLabel)}
                editingPath={editingPath}
                editingContent={editingContent}
                editStatus={editStatus}
                savingNode={savingNode}
                getNodeLabel={(id) => graphNodeLabel(nodes, id)}
                labels={labels}
                t={t}
                onToggleNode={onToggleNode}
                onCycleRiskState={onCycleRiskState}
                onEditNode={onEditNode}
                onChangeEditingContent={onChangeEditingContent}
                onSaveNodeEdit={onSaveNodeEdit}
                onCancelNodeEdit={onCancelNodeEdit}
              />
            )
          })}
        </div>
      )}
      <Pagination
        page={documentNodePage + 1}
        pageCount={documentNodePageCount}
        total={visibleNodeTotal}
        onPrev={onPrevPage}
        onNext={onNextPage}
      />
    </section>
  )
}

export function DocumentGraphView(props: DocumentGraphViewProps) {
  const {
    nodes, edges, editingNode, editingPath, editingContent, editStatus, savingNode,
    onEditNode, onChangeEditingContent, onSaveNodeEdit, onCancelNodeEdit,
  } = props
  const { t } = useTranslation()
  const state = useDocumentGraphState(nodes, edges, editingNode)
  const {
    riskStateOverrides, setRiskStateOverrides, setRiskStateHistory, setExpandedNodeIds,
    setActiveQuickRiskFilterKey, setSelectedNodeType, setSelectedRiskState,
  } = state
  const [riskReportStatus, setRiskReportStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null)
  const sortOptions = useMemo(() => getGraphDocumentSortOptions(), [])
  const quickRiskFilters = useMemo(() => getGraphDocumentQuickRiskFilters(), [])
  const riskSummaryItems = useMemo(
    () => buildGraphRiskSummaryItemsForGroup(state.activeGroupNodes, riskStateOverrides),
    [state.activeGroupNodes, riskStateOverrides],
  )
  const filteredRiskSummaryItems = useMemo(() => filterNonZeroRiskSummaryItems(riskSummaryItems), [riskSummaryItems])
  const totalRiskCount = useMemo(() => getGraphRiskSummaryTotal(riskSummaryItems), [riskSummaryItems])
  const isolationStats = useMemo(() => getGraphDocumentIsolationStats(state.activeGroupNodes, edges), [state.activeGroupNodes, edges])
  const visibleDocumentNodes = state.visibleNodes.slice(
    state.documentNodePage * PAGINATION_PAGE_SIZE,
    (state.documentNodePage + 1) * PAGINATION_PAGE_SIZE,
  )
  const activeGroupIndex = state.groups.findIndex((group) => group.title === state.activeGroup?.title)
  const labels = useMemo(() => buildDocumentGraphLabels(t), [t])

  const toggleNode = useCallback((nodeId: string) => {
    setExpandedNodeIds((current) => {
      const next = new Set(current)
      if (next.has(nodeId)) next.delete(nodeId)
      else next.add(nodeId)
      return next
    })
  }, [setExpandedNodeIds])

  const cycleRiskStateLabel = useCallback((node: GraphNode) => {
    const currentLabel = riskStateOverrides[node.id] ?? getGraphNodeRiskStateLabel(node.type)
    const nextLabel = getNextGraphNodeRiskStateLabel(node.type, currentLabel)
    /* v8 ignore next */
    if (!nextLabel) return
    setRiskStateHistory((history) => [...history, { nodeId: node.id, from: currentLabel, to: nextLabel, timestamp: Date.now() }])
    setRiskStateOverrides((current) => ({ ...current, [node.id]: nextLabel }))
    if (editingNode?.id === node.id) {
      onChangeEditingContent(setGraphNodeRiskStateInContent(editingContent, nextLabel))
    }
  }, [editingContent, editingNode, onChangeEditingContent, riskStateOverrides, setRiskStateHistory, setRiskStateOverrides])

  const applyQuickRiskFilter = useCallback((filterKey: string, nodeType: string, riskState: string) => {
    setActiveQuickRiskFilterKey((current) => {
      if (current === filterKey) {
        setSelectedNodeType("all"); setSelectedRiskState("all"); return ""
      }
      setSelectedNodeType(nodeType); setSelectedRiskState(riskState); return filterKey
    })
  }, [setActiveQuickRiskFilterKey, setSelectedNodeType, setSelectedRiskState])

  const handleExportRiskReport = useCallback(
    () => exportGraphRiskReport(nodes, riskStateOverrides, t, setRiskReportStatus),
    [nodes, riskStateOverrides, t],
  )

  return (
    <div className="editorial-studio-canvas subtle-scroll h-full overflow-auto p-5 sm:p-6">
      <div className="w-full min-w-0 space-y-5">
        <header className="border-b border-border/75 pb-3">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">{t("graph.docTitle")}</h1>
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{t("graph.docHint")}</p>
        </header>
        <DocumentGraphRiskSummaryCard
          totalRiskCount={totalRiskCount} activeQuickRiskFilterKey={state.activeQuickRiskFilterKey}
          riskReportStatus={riskReportStatus} filteredRiskSummaryItems={filteredRiskSummaryItems}
          labels={labels} t={t}
          onClearQuickRiskFilter={() => { setActiveQuickRiskFilterKey(""); setSelectedNodeType("all"); setSelectedRiskState("all") }}
          onExportRiskReport={() => void handleExportRiskReport()}
          onApplyQuickRiskFilter={applyQuickRiskFilter}
        />
        <DocumentGraphFilterToolbar
          groups={state.groups} activeGroupTitle={state.activeGroup?.title}
          activeGroupNodeCount={state.activeGroupNodes.length} selectedNodeType={state.selectedNodeType}
          selectedRiskState={state.selectedRiskState} documentSortMode={state.documentSortMode}
          documentSearchQuery={state.documentSearchQuery} hideUnrelatedNodes={state.hideUnrelatedNodes}
          showOnlyIsolatedNodes={state.showOnlyIsolatedNodes} visibleNodeCount={state.visibleNodes.length}
          isolatedCount={isolationStats.isolated} nodeTypeOptions={state.nodeTypeOptions}
          riskStateOptions={state.riskStateOptions} sortOptions={sortOptions} quickRiskFilters={quickRiskFilters}
          activeQuickRiskFilterKey={state.activeQuickRiskFilterKey} labels={labels} t={t}
          onSelectGroup={(title) => {
            state.setActiveGroupTitle(title); setSelectedNodeType("all"); setSelectedRiskState("all")
            setActiveQuickRiskFilterKey(""); state.setShowOnlyIsolatedNodes(false)
          }}
          onChangeNodeType={setSelectedNodeType} onChangeRiskState={setSelectedRiskState}
          onChangeSortMode={state.setDocumentSortMode} onChangeSearchQuery={state.setDocumentSearchQuery}
          onChangeHideUnrelated={(checked) => { state.setHideUnrelatedNodes(checked); if (checked) state.setShowOnlyIsolatedNodes(false) }}
          onExpandAll={() => setExpandedNodeIds(new Set(state.visibleNodes.map((n) => n.id)))}
          onCollapseAll={() => setExpandedNodeIds((cur) => { const next = new Set(cur); for (const n of state.visibleNodes) next.delete(n.id); return next })}
          onToggleOnlyIsolated={() => { state.setShowOnlyIsolatedNodes((cur) => !cur); state.setHideUnrelatedNodes(false) }}
          onApplyQuickRiskFilter={applyQuickRiskFilter}
        />
        {state.activeGroup && (
          <DocumentGraphActiveGroupSection
            activeGroupTitle={state.activeGroup.title}
            activeGroupIndex={activeGroupIndex}
            visibleNodeTotal={state.visibleNodes.length}
            visibleDocumentNodes={visibleDocumentNodes}
            documentNodePage={state.documentNodePage}
            documentNodePageCount={state.documentNodePageCount}
            showOnlyIsolatedNodes={state.showOnlyIsolatedNodes}
            nodes={nodes}
            edges={edges}
            riskStateOverrides={riskStateOverrides}
            riskStateHistory={state.riskStateHistory}
            expandedNodeIds={state.expandedNodeIds}
            editingNode={editingNode}
            editingPath={editingPath}
            editingContent={editingContent}
            editStatus={editStatus}
            savingNode={savingNode}
            labels={labels}
            t={t}
            onToggleNode={toggleNode}
            onCycleRiskState={cycleRiskStateLabel}
            onEditNode={onEditNode}
            onChangeEditingContent={onChangeEditingContent}
            onSaveNodeEdit={onSaveNodeEdit}
            onCancelNodeEdit={onCancelNodeEdit}
            onPrevPage={() => state.setDocumentNodePage((p) => Math.max(0, p - 1))}
            onNextPage={() => state.setDocumentNodePage((p) => Math.min(state.documentNodePageCount - 1, p + 1))}
          />
        )}
      </div>
    </div>
  )
}
