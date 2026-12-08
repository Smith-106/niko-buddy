import type { TFunction } from "i18next"
import { Button } from "@/components/ui/button"
import type { GraphEdge, GraphNode } from "@/lib/wiki-graph"
import {
  buildGraphNodeRelationSummary,
  getGraphNodeRelatedEdges,
  getGraphNodeRiskLabel,
  getGraphNodeRiskStateLabel,
  getGraphNodeRiskStateLabelColor,
  getGraphNodeTypeLabel,
  getGraphRelationLabel,
  getGraphRiskSummaryItemColor,
} from "@/lib/graph-readable"

export type DocumentGraphSortMode = "default" | "links-desc" | "links-asc" | "title"

export interface RiskStateHistoryEntry {
  nodeId: string
  from: string
  to: string
  timestamp: number
}

export interface DocumentGraphLabels {
  riskStatsTitle: string
  formatRiskPendingTotal: (count: number) => string
  clearFilterBtn: string
  exportReportBtn: string
  nodeTypeLabel: string
  stateLabel: string
  sortByLabel: string
  hideUnrelatedLabel: string
  formatVisibleCount: (visible: number, total: number) => string
  formatIsolatedCount: (count: number) => string
  expandAllBtn: string
  collapseAllBtn: string
  onlyIsolatedBtn: string
  emptyIsolatedHint: string
  emptyFilteredHint: string
  adjustFilterHint: string
  collapseBtn: string
  expandBtn: string
  nodeTypePrefix: string
  linkCountPrefix: string
  sourcePathPrefix: string
  noneFallback: string
  relationColumn: string
  directionOutgoing: string
  directionIncoming: string
  colon: string
}

export function graphDocumentNodeDomId(nodeId: string): string {
  return `graph-doc-node-${nodeId.replace(/[^a-zA-Z0-9_-]/g, "-")}`
}

function graphDocumentButtonClass(active: boolean): string {
  return active
    ? "border-primary bg-primary text-primary-foreground elevation-1"
    : "border-border bg-background text-foreground hover:bg-muted"
}

interface RiskSummaryItem {
  key: string
  label: string
  count: number
  nodeType: string
  riskState: string
}

/** 渲染当前分类风险统计与报告导出卡片。 */
export function DocumentGraphRiskSummaryCard({
  totalRiskCount,
  activeQuickRiskFilterKey,
  riskReportStatus,
  filteredRiskSummaryItems,
  labels,
  t,
  onClearQuickRiskFilter,
  onExportRiskReport,
  onApplyQuickRiskFilter,
}: {
  totalRiskCount: number
  activeQuickRiskFilterKey: string
  riskReportStatus: { kind: "ok" | "error"; text: string } | null
  filteredRiskSummaryItems: RiskSummaryItem[]
  labels: DocumentGraphLabels
  t: TFunction
  onClearQuickRiskFilter: () => void
  onExportRiskReport: () => void
  onApplyQuickRiskFilter: (filterKey: string, nodeType: string, riskState: string) => void
}) {
  return (
    <div className="rounded-lg border bg-card p-4 elevation-1">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium">
          {labels.riskStatsTitle}
          {totalRiskCount > 0 && (
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              {labels.formatRiskPendingTotal(totalRiskCount)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {activeQuickRiskFilterKey && (
            <button
              type="button"
              className="rounded-md border px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              onClick={onClearQuickRiskFilter}
            >
              {labels.clearFilterBtn}
            </button>
          )}
          <button
            type="button"
            className="rounded-md border px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            onClick={onExportRiskReport}
          >
            {labels.exportReportBtn}
          </button>
        </div>
        {riskReportStatus ? (
          <p
            role={riskReportStatus.kind === "error" ? "alert" : "status"}
            className={`mt-2 text-xs ${riskReportStatus.kind === "error" ? "text-destructive" : "text-muted-foreground"}`}
          >
            {riskReportStatus.text}
          </p>
        ) : null}
      </div>
      {filteredRiskSummaryItems.length === 0 ? (
        <div className="mt-3 text-sm text-muted-foreground">{t("graph.noRisks")}</div>
      ) : (
        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {filteredRiskSummaryItems.map((item) => {
            const color = getGraphRiskSummaryItemColor(item)
            return (
              <button
                key={item.key}
                type="button"
                className={`rounded-md border p-3 text-left transition-colors ${color.bg} ${color.border} ${graphDocumentButtonClass(activeQuickRiskFilterKey === item.key)}`}
                onClick={() => onApplyQuickRiskFilter(item.key, item.nodeType, item.riskState)}
              >
                <div className={`text-xs ${color.text}`}>{item.label}</div>
                <div className={`mt-1 text-lg font-semibold ${color.text}`}>{item.count}</div>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

interface FilterOption {
  value: string
  label: string
}

interface QuickRiskFilter {
  key: string
  label: string
  nodeType: string
  riskState: string
}

interface DocumentGraphFilterToolbarProps {
  groups: ReadonlyArray<{ title: string; nodes: GraphNode[] }>
  activeGroupTitle: string | undefined
  activeGroupNodeCount: number
  selectedNodeType: string
  selectedRiskState: string
  documentSortMode: DocumentGraphSortMode
  documentSearchQuery: string
  hideUnrelatedNodes: boolean
  showOnlyIsolatedNodes: boolean
  visibleNodeCount: number
  isolatedCount: number
  nodeTypeOptions: FilterOption[]
  riskStateOptions: FilterOption[]
  sortOptions: FilterOption[]
  quickRiskFilters: QuickRiskFilter[]
  activeQuickRiskFilterKey: string
  labels: DocumentGraphLabels
  t: TFunction
  onSelectGroup: (title: string) => void
  onChangeNodeType: (value: string) => void
  onChangeRiskState: (value: string) => void
  onChangeSortMode: (mode: DocumentGraphSortMode) => void
  onChangeSearchQuery: (value: string) => void
  onChangeHideUnrelated: (checked: boolean) => void
  onExpandAll: () => void
  onCollapseAll: () => void
  onToggleOnlyIsolated: () => void
  onApplyQuickRiskFilter: (filterKey: string, nodeType: string, riskState: string) => void
}

/** 渲染分组切换、筛选控件、统计操作条与快捷风险过滤按钮。 */
export function DocumentGraphFilterToolbar(props: DocumentGraphFilterToolbarProps) {
  const { labels, t } = props
  return (
    <div className="rounded-lg border bg-card p-4 elevation-1">
      <div className="flex flex-wrap gap-2">
        {props.groups.map((group) => (
          <button
            key={group.title}
            type="button"
            className={`rounded-md border px-3 py-1.5 text-sm transition-colors ${graphDocumentButtonClass(group.title === props.activeGroupTitle)}`}
            onClick={() => props.onSelectGroup(group.title)}
          >
            {group.title} {group.nodes.length}
          </button>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">{labels.nodeTypeLabel}</span>
        <select
          aria-label={t("graph.nodeTypeFilterLabel")}
          className="h-8 rounded-md border bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          value={props.selectedNodeType}
          onChange={(event) => props.onChangeNodeType(event.target.value)}
        >
          {props.nodeTypeOptions.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        <span className="text-muted-foreground">{labels.stateLabel}</span>
        <select
          aria-label={t("graph.riskStateFilterLabel")}
          className="h-8 rounded-md border bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          value={props.selectedRiskState}
          onChange={(event) => props.onChangeRiskState(event.target.value)}
        >
          {props.riskStateOptions.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        <span className="text-muted-foreground">{labels.sortByLabel}</span>
        <select
          aria-label={t("graph.sortByLabel")}
          className="h-8 rounded-md border bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-ring"
          value={props.documentSortMode}
          onChange={(event) => props.onChangeSortMode(event.target.value as DocumentGraphSortMode)}
        >
          {props.sortOptions.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        <input
          className="h-8 min-w-56 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring"
          value={props.documentSearchQuery}
          onChange={(event) => props.onChangeSearchQuery(event.target.value)}
          placeholder={t("graph.searchPlaceholder")}
        />
        <label className="flex h-8 items-center gap-2 rounded-md border bg-background px-3 text-sm text-muted-foreground">
          <input
            type="checkbox"
            checked={props.hideUnrelatedNodes}
            onChange={(event) => props.onChangeHideUnrelated(event.target.checked)}
          />
          {labels.hideUnrelatedLabel}
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span>{labels.formatVisibleCount(props.visibleNodeCount, props.activeGroupNodeCount)}</span>
        <span>·</span>
        <span>{labels.formatIsolatedCount(props.isolatedCount)}</span>
        <button
          type="button"
          className="rounded-md border px-2 py-1 text-xs transition-colors hover:bg-muted"
          onClick={props.onExpandAll}
          disabled={props.visibleNodeCount === 0}
        >
          {labels.expandAllBtn}
        </button>
        <button
          type="button"
          className="rounded-md border px-2 py-1 text-xs transition-colors hover:bg-muted"
          onClick={props.onCollapseAll}
          disabled={props.visibleNodeCount === 0}
        >
          {labels.collapseAllBtn}
        </button>
        <button
          type="button"
          data-testid="graph-orphan-filter-toggle"
          className={`rounded-md border px-2 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${graphDocumentButtonClass(props.showOnlyIsolatedNodes)}`}
          disabled={props.isolatedCount === 0}
          onClick={props.onToggleOnlyIsolated}
        >
          {labels.onlyIsolatedBtn}
        </button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">{t("graph.riskQuickFilter")}</span>
        {props.quickRiskFilters.map((filter) => (
          <button
            key={filter.key}
            type="button"
            className={`rounded-md border px-2 py-1 text-xs transition-colors ${graphDocumentButtonClass(props.activeQuickRiskFilterKey === filter.key)}`}
            onClick={() => props.onApplyQuickRiskFilter(filter.key, filter.nodeType, filter.riskState)}
          >
            {filter.label}
          </button>
        ))}
      </div>
    </div>
  )
}

/** 渲染节点展开后的技术详情折叠区（基本信息与关系网络表）。 */
function DocumentGraphNodeTechDetails({
  node,
  nodeEdges,
  getNodeLabel,
  labels,
  t,
}: {
  node: GraphNode
  nodeEdges: GraphEdge[]
  getNodeLabel: (id: string) => string
  labels: DocumentGraphLabels
  t: TFunction
}) {
  return (
    <details className="rounded-md border bg-muted/20 p-3">
      <summary className="cursor-pointer text-sm font-medium">{t("graph.techInfo")}</summary>
      <div className="mt-3 space-y-3">
        <div>
          <div className="mb-1 font-medium">{t("graph.basicInfo")}</div>
          <ul className="space-y-1 text-muted-foreground">
            <li>{labels.nodeTypePrefix}{getGraphNodeTypeLabel(node.type)}</li>
            <li>{labels.linkCountPrefix}{node.linkCount}</li>
            <li>{labels.sourcePathPrefix}{node.path || labels.noneFallback}</li>
          </ul>
        </div>
        <div>
          <div className="mb-1 font-medium">{t("graph.relationNetwork")}</div>
          {nodeEdges.length === 0 ? (
            <p className="text-muted-foreground">{t("graph.noRelations")}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b text-left text-muted-foreground">
                    <th className="py-1 pr-3">{t("graph.relatedObject")}</th>
                    <th className="py-1 pr-3">{labels.relationColumn}</th>
                    <th className="py-1 pr-3">{t("graph.direction")}</th>
                    <th className="py-1">{t("graph.weight")}</th>
                  </tr>
                </thead>
                <tbody>
                  {nodeEdges.slice(0, 12).map((edge) => {
                    const isSource = edge.source === node.id
                    const otherId = isSource ? edge.target : edge.source
                    return (
                      <tr key={`${edge.source}-${edge.target}-${otherId}`} className="border-b last:border-0">
                        <td className="py-1 pr-3">{getNodeLabel(otherId)}</td>
                        <td className="py-1 pr-3">{getGraphRelationLabel(edge.relation)}</td>
                        <td className="py-1 pr-3">{isSource ? labels.directionOutgoing : labels.directionIncoming}</td>
                        <td className="py-1">{edge.weight}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </details>
  )
}

interface DocumentGraphNodeCardProps {
  node: GraphNode
  headingPrefix: string
  nodes: GraphNode[]
  edges: GraphEdge[]
  riskStateOverride: string | undefined
  nodeHistory: RiskStateHistoryEntry[]
  isExpanded: boolean
  isEditing: boolean
  isDangerNode: boolean
  editingPath: string
  editingContent: string
  editStatus: string | null
  savingNode: boolean
  getNodeLabel: (id: string) => string
  labels: DocumentGraphLabels
  t: TFunction
  onToggleNode: (nodeId: string) => void
  onCycleRiskState: (node: GraphNode) => void
  onEditNode: (node: GraphNode) => void
  onChangeEditingContent: (content: string) => void
  onSaveNodeEdit: () => void
  onCancelNodeEdit: () => void
}

/** 渲染节点内联档案编辑区。 */
function DocumentGraphNodeInlineEditor({
  nodeLabel,
  editingPath,
  editingContent,
  editStatus,
  savingNode,
  colon,
  t,
  onChangeEditingContent,
  onSaveNodeEdit,
  onCancelNodeEdit,
}: {
  nodeLabel: string
  editingPath: string
  editingContent: string
  editStatus: string | null
  savingNode: boolean
  colon: string
  t: TFunction
  onChangeEditingContent: (content: string) => void
  onSaveNodeEdit: () => void
  onCancelNodeEdit: () => void
}) {
  return (
    <div className="mt-4 rounded-md border bg-muted/30 p-3">
      <div className="mb-2 flex items-center justify-between gap-3">
        <div>
          <div className="text-sm font-medium">{t("graph.editingProfileFor", { label: nodeLabel })}</div>
          <div className="mt-1 text-xs text-muted-foreground">{t("graph.profilePath")}{colon}{editingPath}</div>
        </div>
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={onCancelNodeEdit}>
          {t("graph.cancelProfileInline")}
        </Button>
      </div>
      <textarea
        className="h-72 w-full resize-y rounded-md border bg-background p-3 font-mono text-sm outline-none focus:ring-2 focus:ring-ring"
        value={editingContent}
        onChange={(event) => onChangeEditingContent(event.target.value)}
      />
      <div className="mt-2 flex items-center justify-between gap-3">
        <div className="text-xs text-muted-foreground">{editStatus ?? t("graph.editNodeStatusDefault")}</div>
        <Button size="sm" className="h-8 text-xs" onClick={onSaveNodeEdit} disabled={savingNode}>
          {savingNode ? t("graph.savingNode") : t("graph.saveProfileInline")}
        </Button>
      </div>
    </div>
  )
}

/** 渲染单个文档图谱节点卡片（含折叠摘要、状态循环标签、历史记录与内联编辑区）。 */
export function DocumentGraphNodeCard(props: DocumentGraphNodeCardProps) {
  const { node, nodes, edges, isExpanded, isEditing, labels, t } = props
  const nodeEdges = getGraphNodeRelatedEdges(edges, node.id)
  const eventEdges = nodeEdges.filter((edge) => {
    const otherId = edge.source === node.id ? edge.target : edge.source
    const otherNode = nodes.find((item) => item.id === otherId)
    return otherNode?.type === "event" || otherNode?.type === "chapter" || otherNode?.type === "outline"
  })
  const riskLabel = getGraphNodeRiskLabel(node.type)
  const riskStateLabel = props.riskStateOverride ?? getGraphNodeRiskStateLabel(node.type)
  const labelColor = riskStateLabel ? getGraphNodeRiskStateLabelColor(riskStateLabel) : null
  const relationSummary = isExpanded ? buildGraphNodeRelationSummary(node, nodes, edges) : []

  return (
    <article
      id={graphDocumentNodeDomId(node.id)}
      className={`scroll-mt-4 rounded-md border bg-background p-4 ${props.isDangerNode ? "border-l-4 border-l-destructive bg-destructive/[0.03]" : ""}`}
    >
      <button type="button" className="flex w-full items-start justify-between gap-3 text-left" onClick={() => props.onToggleNode(node.id)}>
        <div>
          <h3 className="break-words text-base font-semibold">{props.headingPrefix} {node.label}</h3>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{getGraphNodeTypeLabel(node.type)} · {t("graph.contextNodeLinks", { count: node.linkCount })}</span>
            {riskLabel && <span className="rounded border border-warning bg-warning/10 px-1.5 py-0.5 text-xs text-warning-foreground dark:border-warning dark:text-warning-foreground">{riskLabel}</span>}
          </div>
        </div>
        <span className="shrink-0 rounded-md border px-2 py-1 text-xs text-muted-foreground">
          {isExpanded ? labels.collapseBtn : labels.expandBtn}
        </span>
      </button>

      {riskStateLabel && labelColor && (
        <button
          type="button"
          className={`mt-2 rounded border px-1.5 py-0.5 text-xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${labelColor.bg} ${labelColor.border} ${labelColor.text}`}
          aria-label={`${t("graph.riskStateFilterLabel")}: ${riskStateLabel}`}
          onClick={() => props.onCycleRiskState(node)}
        >
          {riskStateLabel}
        </button>
      )}

      {isExpanded && (
        <>
          <div className="mt-4 flex justify-end">
            <Button variant="outline" size="sm" className="h-7 shrink-0 text-xs" onClick={() => props.onEditNode(node)}>
              {t("graph.editProfileInline")}
            </Button>
          </div>
          <div className="mt-4 space-y-3 text-sm">
            <div>
              <div className="mb-2 font-medium">{t("graph.relationSummary")}</div>
              {relationSummary.length === 0 ? (
                <p className="text-muted-foreground">{t("graph.noRelationSummary")}</p>
              ) : (
                <div className="space-y-2">
                  {relationSummary.map((summary) => (
                    <div key={summary.title} className="rounded-md border bg-muted/20 px-3 py-2">
                      <div className="text-xs font-medium text-muted-foreground">{summary.title}</div>
                      <div className="mt-1 text-sm">
                        {summary.items?.map((item, i) => (
                          <span key={`${summary.title}#${i}-${item}`} className="inline-flex items-center px-1.5 py-0.5 rounded text-xs bg-muted text-muted-foreground mr-1 mb-1">{item}</span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div>
              <div className="mb-1 font-medium">{t("graph.relatedEvents")}</div>
              {eventEdges.length === 0 ? (
                <p className="text-muted-foreground">{t("graph.noRelatedEvents")}</p>
              ) : (
                <ul className="space-y-1 text-muted-foreground">
                  {eventEdges.slice(0, 8).map((edge) => {
                    const otherId = edge.source === node.id ? edge.target : edge.source
                    return <li key={`${edge.source}-${edge.target}-${otherId}`}>{props.getNodeLabel(otherId)}{labels.colon}{getGraphRelationLabel(edge.relation)}</li>
                  })}
                </ul>
              )}
            </div>
            {props.nodeHistory.length > 0 && (
              <div>
                <div className="mb-1 font-medium">{t("graph.statusHistory")}</div>
                <ul className="space-y-1 text-muted-foreground text-xs">
                  {props.nodeHistory.slice(-10).reverse().map((entry) => {
                    const time = new Date(entry.timestamp)
                    const timeStr = `${time.getHours().toString().padStart(2, "0")}:${time.getMinutes().toString().padStart(2, "0")}:${time.getSeconds().toString().padStart(2, "0")}`
                    return (
                      <li key={`${entry.timestamp}-${entry.from}-${entry.to}`}>
                        <span className="text-muted-foreground">{timeStr}</span> {entry.from} → {entry.to}
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
            <DocumentGraphNodeTechDetails node={node} nodeEdges={nodeEdges} getNodeLabel={props.getNodeLabel} labels={labels} t={t} />
          </div>
          {isEditing && (
            <DocumentGraphNodeInlineEditor
              nodeLabel={node.label}
              editingPath={props.editingPath}
              editingContent={props.editingContent}
              editStatus={props.editStatus}
              savingNode={props.savingNode}
              colon={labels.colon}
              t={t}
              onChangeEditingContent={props.onChangeEditingContent}
              onSaveNodeEdit={props.onSaveNodeEdit}
              onCancelNodeEdit={props.onCancelNodeEdit}
            />
          )}
        </>
      )}
    </article>
  )
}
